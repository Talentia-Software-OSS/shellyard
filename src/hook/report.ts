// Run by an AI tool other than Claude Code when it has something to report, typically the end
// of a turn (Codex runs it as its notify program). It posts what the tool hands it, a JSON
// document as the last argument or on stdin, to the local ShellYard server, which asks the
// session's adapter what it means. Like the hook script it must never disturb the tool: exit
// code 0 whatever happens, a short timeout, and nothing printed.

async function readStdin(): Promise<string> {
  let body = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) body += chunk;
  return body;
}

async function main(): Promise<void> {
  const port = process.env.SHELLYARD_PORT;
  const sessionId = process.env.SHELLYARD_SESSION_ID;
  const token = process.env.SHELLYARD_HOOK_TOKEN;
  if (!port || !sessionId || !token) return;
  const given = process.argv.slice(2);
  const body = given.length > 0 ? given[given.length - 1]! : await readStdin();
  // Only a JSON document is worth sending; anything else would be refused anyway.
  JSON.parse(body);
  await fetch(`http://127.0.0.1:${port}/api/report/${encodeURIComponent(sessionId)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-shellyard-hook-token': token },
    body,
    signal: AbortSignal.timeout(2000),
  });
}

main()
  .catch(() => {
    // A stopped server or a slow one is not the tool's problem.
  })
  .finally(() => process.exit(0));
