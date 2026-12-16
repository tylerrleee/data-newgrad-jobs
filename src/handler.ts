import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { config, slackConfig } from "./config.ts";
import { createHandler } from "./lambda.ts";
import { createLog } from "./log.ts";
import { s3Snapshots } from "./s3-snapshot.ts";
import { createSlackPoster } from "./slack.ts";
import { sources } from "./sources/index.ts";

// The Lambda entry point (bundled by `bun run build`): the handler of template.yaml is handler.handler.
// Settings come from the function's environment; see template.yaml.

function setting(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

// stdout goes to CloudWatch; the function's disk is read-only apart from /tmp, so no log file.
const log = createLog();
let token: Promise<string> | undefined;

/** The bot token lives in an SSM SecureString, read once per container. */
function slackToken(): Promise<string> {
  token ??= new SSMClient({})
    .send(new GetParameterCommand({ Name: setting("JOBBO_SLACK_TOKEN_PARAM"), WithDecryption: true }))
    .then((response) => response.Parameter?.Value ?? Promise.reject(new Error("the Slack token parameter is empty")))
    .catch((error) => {
      token = undefined;
      throw error;
    });
  return token;
}

export const handler = createHandler({
  store: s3Snapshots(setting("JOBBO_SNAPSHOT_BUCKET"), process.env.JOBBO_SNAPSHOT_KEY ?? "jobbo.sqlite"),
  dbPath: config.dbPath,
  sources,
  log,
  async slack() {
    process.env.SLACK_BOT_TOKEN = await slackToken();
    const { token: botToken, channel } = slackConfig();
    return { channel, poster: createSlackPoster(botToken, channel, log) };
  },
});
