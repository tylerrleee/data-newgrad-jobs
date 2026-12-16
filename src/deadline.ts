/** True once `deadline` (epoch milliseconds) has passed; without a deadline it never has. */
export function pastDeadline(deadline: number | undefined): boolean {
  return deadline !== undefined && Date.now() >= deadline;
}
