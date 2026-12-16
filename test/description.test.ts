import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Database } from "../src/sqlite.ts";
import { openDb } from "../src/db.ts";
import { describePending, endpoint, fetchDescription, htmlToText, type Description } from "../src/description.ts";
import { HttpError } from "../src/http.ts";
import { ingest } from "../src/ingest.ts";
import type { Log } from "../src/log.ts";
import { ecr, listing, simplify } from "./helpers.ts";

const silent: Log = { info() {}, warn() {}, error() {} };

describe("htmlToText", () => {
  test("puts paragraphs, headings and list items on their own lines", () => {
    const html =
      "<h3>Requirements</h3><p>You&#39;ll need:</p><ul><li>3+ years of SQL</li><li>Python &amp; R</li></ul>" +
      "<p><strong>Nice to have</strong><br>Spark&nbsp;experience</p><style>p { color: red }</style>";
    expect(htmlToText(html)).toBe(
      "Requirements\nYou'll need:\n- 3+ years of SQL\n- Python & R\nNice to have\nSpark experience",
    );
  });

  test("keeps a list item's dash with its paragraph", () => {
    expect(htmlToText("<p>Desired:</p><ul><li><p>SQL</p></li><li><p>Spark</p></li></ul>")).toBe("Desired:\n- SQL\n- Spark");
  });
});

describe("endpoint", () => {
  test("Greenhouse boards, and company sites once the board is known", () => {
    const board = endpoint("https://job-boards.greenhouse.io/acme/jobs/4324855009");
    expect(board?.url).toBe("https://boards-api.greenhouse.io/v1/boards/acme/jobs/4324855009");
    expect(board?.read(JSON.stringify({ content: "&lt;p&gt;2+ years of experience&lt;/p&gt;" }))).toBe(
      "2+ years of experience",
    );
    expect(endpoint("https://www.acme.com/careers/8843495002?gh_jid=8843495002")).toBeUndefined();
    expect(endpoint("https://www.acme.com/careers/8843495002?gh_jid=8843495002", "acme")?.url).toBe(
      "https://boards-api.greenhouse.io/v1/boards/acme/jobs/8843495002",
    );
  });

  test("Lever, including its lists and the EU site", () => {
    const id = "6ed76ce8-4156-4b60-b120-403538bd66cd";
    const lever = endpoint(`https://jobs.lever.co/acme/${id}/apply`);
    expect(lever?.url).toBe(`https://api.lever.co/v0/postings/acme/${id}`);
    const body = {
      descriptionPlain: "About the role",
      lists: [{ text: "What We Require", content: "<li>3+ years of experience</li>" }],
      additionalPlain: "Benefits",
    };
    expect(lever?.read(JSON.stringify(body))).toBe("About the role\nWhat We Require\n- 3+ years of experience\nBenefits");
    expect(endpoint(`https://jobs.eu.lever.co/acme/${id}`)?.url).toBe(`https://api.eu.lever.co/v0/postings/acme/${id}`);
  });

  test("Ashby picks the job out of its board", () => {
    const id = "f718bcfe-3f5b-4682-a294-697499caf813";
    const ashby = endpoint(`https://jobs.ashbyhq.com/acme/${id}`);
    expect(ashby?.url).toBe("https://api.ashbyhq.com/posting-api/job-board/acme");
    const board = { jobs: [{ id: "other", descriptionHtml: "<p>no</p>" }, { id, descriptionHtml: "<p>yes</p>" }] };
    expect(ashby?.read(JSON.stringify(board))).toBe("yes");
    expect(ashby?.read(JSON.stringify({ jobs: [] }))).toBeUndefined();
  });

  test("Workday, with or without a locale and an apply step", () => {
    const path = "job/USA-NC-Cary/Data-Analyst_JR00047125";
    const api = `https://abb.wd3.myworkdayjobs.com/wday/cxs/abb/external_career_page/${path}`;
    expect(endpoint(`https://abb.wd3.myworkdayjobs.com/external_career_page/${path}`)?.url).toBe(api);
    expect(endpoint(`https://abb.wd3.myworkdayjobs.com/en-US/external_career_page/${path}/apply`)?.url).toBe(api);
    const workday = endpoint(`https://abb.wd3.myworkdayjobs.com/external_career_page/${path}`);
    expect(workday?.read(JSON.stringify({ jobPostingInfo: { jobDescription: "<p>Hi</p>" } }))).toBe("Hi");
  });

  test("other sites aren't read", () => {
    expect(endpoint("https://careers-acme.icims.com/jobs/12345/data-analyst/job")).toBeUndefined();
    expect(endpoint("not a url")).toBeUndefined();
  });
});

describe("fetchDescription", () => {
  // The ATS hosts are fixed, so requests are answered by URL instead of by a local server.
  type Reply = Response | (() => Promise<Response>);
  let routes: Map<string, Reply>;
  let requested: string[];
  let spy: ReturnType<typeof spyOn<typeof globalThis, "fetch">>;

  const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
  const redirect = (location: string) => new Response(null, { status: 301, headers: { Location: location } });

  beforeEach(() => {
    routes = new Map();
    requested = [];
    spy = spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : String(input);
      requested.push(url);
      const reply = routes.get(url);
      if (reply === undefined) return new Response("not found", { status: 404 });
      return typeof reply === "function" ? reply() : reply.clone();
    }) as typeof fetch);
  });
  afterEach(() => spy.mockRestore());

  const greenhouseApi = "https://boards-api.greenhouse.io/v1/boards/acme/jobs/1";
  const greenhouseJob = json({ content: "&lt;p&gt;3+ years of experience&lt;/p&gt;" });

  test("reads a Greenhouse board posting", async () => {
    routes.set(greenhouseApi, greenhouseJob);
    expect(await fetchDescription(["https://job-boards.greenhouse.io/acme/jobs/1"])).toEqual({
      status: "ok",
      text: "3+ years of experience",
    });
    expect(requested).toEqual([greenhouseApi]);
  });

  test("reads Lever, Ashby and Workday postings", async () => {
    const id = "6ed76ce8-4156-4b60-b120-403538bd66cd";
    routes.set(`https://api.lever.co/v0/postings/acme/${id}`, json({ descriptionPlain: "Lever text" }));
    routes.set("https://api.ashbyhq.com/posting-api/job-board/acme", json({ jobs: [{ id, descriptionHtml: "<p>Ashby text</p>" }] }));
    routes.set(
      "https://acme.wd1.myworkdayjobs.com/wday/cxs/acme/careers/job/NYC/Analyst_R1",
      json({ jobPostingInfo: { jobDescription: "<p>Workday text</p>" } }),
    );
    expect(await fetchDescription([`https://jobs.lever.co/acme/${id}`])).toEqual({ status: "ok", text: "Lever text" });
    expect(await fetchDescription([`https://jobs.ashbyhq.com/acme/${id}`])).toEqual({ status: "ok", text: "Ashby text" });
    expect(await fetchDescription(["https://acme.wd1.myworkdayjobs.com/en-US/careers/job/NYC/Analyst_R1"])).toEqual({
      status: "ok",
      text: "Workday text",
    });
  });

  test("finds the board of a Greenhouse job on a company site from the embed redirect", async () => {
    routes.set(
      "https://boards.greenhouse.io/embed/job_app?token=1",
      redirect("https://job-boards.greenhouse.io/embed/job_app?for=acme&token=1"),
    );
    routes.set(greenhouseApi, greenhouseJob);
    expect(await fetchDescription(["https://acme.com/careers/1?gh_jid=1"])).toEqual({
      status: "ok",
      text: "3+ years of experience",
    });
    // The redirect names the board, so its target is never requested.
    expect(requested).toEqual(["https://boards.greenhouse.io/embed/job_app?token=1", greenhouseApi]);
  });

  test("a URL with the board in it goes before the embed lookup, whatever the order", async () => {
    routes.set(greenhouseApi, greenhouseJob);
    const description = await fetchDescription([
      "https://acme.com/careers/1?gh_jid=1",
      "https://job-boards.greenhouse.io/acme/jobs/1",
    ]);
    expect(description.status).toBe("ok");
    expect(requested).toEqual([greenhouseApi]);
  });

  test("an empty posting falls through to the job's next URL", async () => {
    const id = "6ed76ce8-4156-4b60-b120-403538bd66cd";
    routes.set(greenhouseApi, json({ content: "" }));
    routes.set(`https://api.lever.co/v0/postings/acme/${id}`, json({ descriptionPlain: "Lever text" }));
    expect(
      await fetchDescription(["https://job-boards.greenhouse.io/acme/jobs/1", `https://jobs.lever.co/acme/${id}`]),
    ).toEqual({ status: "ok", text: "Lever text" });
  });

  test("an Ashby board without the job is unavailable", async () => {
    routes.set("https://api.ashbyhq.com/posting-api/job-board/acme", json({ jobs: [] }));
    expect(await fetchDescription(["https://jobs.ashbyhq.com/acme/f718bcfe-3f5b-4682-a294-697499caf813"])).toEqual({
      status: "unavailable",
    });
  });

  test("sites jobbo can't read are unavailable without a request", async () => {
    expect(
      await fetchDescription(["https://careers-acme.icims.com/jobs/12345/data-analyst/job", "https://acme.com/jobs/7"]),
    ).toEqual({ status: "unavailable" });
    expect(requested).toEqual([]);
  });

  test("an embed redirect that names no board is unavailable", async () => {
    routes.set("https://boards.greenhouse.io/embed/job_app?token=1", redirect("https://acme.com/careers"));
    expect(await fetchDescription(["https://acme.com/careers/1?gh_jid=1"])).toEqual({ status: "unavailable" });
    expect(requested).toEqual(["https://boards.greenhouse.io/embed/job_app?token=1"]);
  });

  test("an HTTP error throws with its status, for describePending to sort out", async () => {
    routes.set(greenhouseApi, new Response("forbidden", { status: 403 }));
    const error = await fetchDescription(["https://job-boards.greenhouse.io/acme/jobs/1"]).catch((caught) => caught);
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).status).toBe(403);
  });

  test("a network failure throws", async () => {
    routes.set(greenhouseApi, () => Promise.reject(new TypeError("fetch failed")));
    await expect(fetchDescription(["https://job-boards.greenhouse.io/acme/jobs/1"])).rejects.toThrow("fetch failed");
  });
});

describe("describePending", () => {
  let db: Database;
  const now = new Date("2026-09-24T20:00:00Z");
  beforeEach(() => {
    db = openDb(":memory:");
  });

  function stored() {
    return db.query<{ job_id: number; status: string; text: string | null }, []>(
      "SELECT job_id, status, text FROM descriptions ORDER BY job_id",
    ).all();
  }

  test("reads each job that may be posted once, with all its URLs", async () => {
    ingest(db, simplify, [
      listing({ sourceId: "a", url: "https://job-boards.greenhouse.io/acme/jobs/1" }),
      listing({ sourceId: "b", url: "https://job-boards.greenhouse.io/acme/jobs/2", roleMatch: false }),
      listing({ sourceId: "c", url: "https://job-boards.greenhouse.io/acme/jobs/3", postedDay: "2026-09-01" }),
      listing({ sourceId: "d", url: "https://job-boards.greenhouse.io/acme/jobs/4", title: "Data Scientist, PhD" }),
    ], { complete: false, now });
    ingest(db, ecr, [listing({ sourceId: "e", url: "https://acme.com/careers/1?gh_jid=1" })], { complete: false, now });

    const calls: string[][] = [];
    const fetch = async (urls: string[]): Promise<Description> => {
      calls.push(urls);
      return { status: "ok", text: "2+ years of experience" };
    };
    await describePending(db, { now, since: "2026-09-20", postInternational: false, log: silent, fetch, paceMs: 0 });
    // The URL shown (ECR's) first, then the job's other URLs.
    expect(calls).toEqual([["https://acme.com/careers/1?gh_jid=1", "https://job-boards.greenhouse.io/acme/jobs/1"]]);
    expect(stored()).toEqual([{ job_id: 1, status: "ok", text: "2+ years of experience" }]);

    await describePending(db, { now, since: "2026-09-20", postInternational: false, log: silent, fetch, paceMs: 0 });
    expect(calls).toHaveLength(1);
  });

  test("a failed fetch is tried again next run, a refused one isn't", async () => {
    ingest(db, simplify, [listing({ sourceId: "a", url: "https://job-boards.greenhouse.io/acme/jobs/1" })], {
      complete: false,
      now,
    });
    const failing = async (): Promise<Description> => {
      throw new Error("timeout");
    };
    await describePending(db, { now, since: "2026-09-20", postInternational: false, log: silent, fetch: failing, paceMs: 0 });
    expect(stored()).toEqual([]);
    const refused = async (): Promise<Description> => {
      throw new HttpError("https://boards-api.greenhouse.io/v1/boards/acme/jobs/1", 403);
    };
    await describePending(db, { now, since: "2026-09-20", postInternational: false, log: silent, fetch: refused, paceMs: 0 });
    expect(stored()).toEqual([{ job_id: 1, status: "unavailable", text: null }]);
  });
});
