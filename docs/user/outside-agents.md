# Outside agents

To let another app control T3 Code, run **Use T3 Code in another app (MCP)** from the command palette. For the reverse direction see [MCP servers and skills](./tools.md).

**Access covers the environment.** A project ID selects a target without restricting access to it. Don't authorize a client that should only see one project.

Enable [T3 Connect](./remote-access.md) for cloud assistants. Copy **MCP URL** in **Settings → Sharing & access** or run `t3 mcp url` on the host. OAuth needs HTTPS or localhost.

## CLI clients and ChatGPT

- **Claude Code**:
  ```sh
  claude mcp add --transport http t3 https://<environment-address>/mcp
  claude mcp login t3   # add --no-browser on headless hosts
  ```
- **Codex**:
  ```sh
  codex mcp add t3 --url https://<environment-address>/mcp
  codex mcp login t3    # add --no-browser on headless hosts
  ```
- **ChatGPT / other OAuth MCP clients**: Add a custom remote MCP server pointing to `https://<environment-address>/mcp` with **OAuth** authentication (no client ID or secret needed).

## Approve access and permissions

The first time an outside agent connects, approve its sign-in page (via your T3 Connect account, an already-authorized browser, or a one-time pairing code from **Settings → Sharing & access** / `t3 auth pairing create`).

- **Read only**: Inspect projects, threads, providers, and models.
- **Supervised → Full access**: Also launch, message, and stop threads up to the granted permission mode. Managing [workflow runs](./workflows.md) or using approval-skipping agent modes requires **Full access** (or your policy's maximum mode).
- Sign-ins last **30 days**; revoke anytime in **Settings → Sharing & access**.

Call `t3_thread_launch` with a `title`, a `message` and either `projectId` or `scratch: true`. Include a unique `clientRequestId` for recovery. Follow up with `t3_thread_wait` or `t3_thread_read`. T3 Code can't wake an outside agent, but it can call your bot through a [completion webhook](#completion-webhook).

If a launch reply is lost, call `t3_thread_list` in the same session and environment before retrying. Pass the original `clientRequestId` and `projectId`. For Scratch, replace `projectId` with `allProjects: true`.

## Completion webhook

T3 Code can POST to an address of yours each time a thread an outside agent launched finishes a turn, so a bot does not have to poll. Add the receiver's address and key to `<t3-home>/userdata/settings.json` on the server (`~/.t3/userdata/settings.json` by default):

```json
{
  "completionWebhook": {
    "url": "https://bot.example.com/hook",
    "key": "the-receivers-key"
  }
}
```

T3 Code reads the file as soon as it's saved, moves the key to its secret store and leaves dots in its place. To turn the webhook off, clear `url` or `key`. The address must use `https://`, except for a receiver on the server machine itself.

Then have the agent pass `notifyOnCompletion: true` to `t3_thread_launch`. If the reply has a `runId` and no `next`, the webhook will be called. A `next` means it won't be, and tells the agent how to wait instead. When a turn of that thread and the work it delegated end, T3 Code sends this once, with the header `Authorization: Bearer <key>`:

```json
{
  "threadId": "…",
  "projectId": "…",
  "runId": "…",
  "outcome": "completed",
  "link": "https://app.t3.codes/threads/…",
  "title": "Fix the login bug"
}
```

- The first turn and every later one each send their own notice, with their own `runId`. That includes a turn you start by typing in the thread yourself, or one a scheduled task or a pull request watch starts. The agent passes nothing extra to `t3_thread_send`.
- A message that steers the running turn sends no notice of its own; that turn's notice covers it. A queued message sends one when it runs as its own turn.
- `outcome` is `completed`, `failed`, `interrupted`, `cancelled` or `rolled_back`.
- Threads you start yourself, threads launched by another T3 Code thread, forks and subagents never call it.
- A delivery that fails is retried twice, then only logged. Because a slow receiver can get the same notice twice, use `runId` to ignore repeats.
- A notice is lost if the turn takes more than 24 hours.
- Server restarts and updates don't lose notices: T3 Code keeps following the thread until you delete it, and a turn the restart cut off sends its notice once it ends.
- This also works for a thread launched in a [linked environment](./remote-access.md#link-another-environment). While that machine is asleep or out of reach, notices wait until it is back. After a long gap, you get notices only for the thread's most recent turns (about 10). If it runs an older T3 Code version that doesn't share its threads over a link, only the first turn sends a notice. Removing the link stops the notices.

## Host scripts (`t3 thread`)

On the server machine itself, drive threads directly without OAuth:

```sh
id=$(t3 thread start . "Find why the tests are slow")
t3 thread send "$id" "Now fix it" --wait
t3 thread send "$id" "Start over: review the diff" --fresh
t3 thread show "$id"
t3 thread configure "$id" --provider codex --model gpt-5.5
t3 thread settle "$id"
t3 thread list
```

- Pass `--worktree <base-branch>`, `--title` / `--generate-title`, `--provider <id> --model <slug>`, `--option id=value` (e.g. `reasoningEffort=high` for Codex, `effort=high` for Claude), or `-` to read the prompt from stdin.
- Without `--worktree`, a thread starts where the project's new threads do by default. Pass `--local` to start it in the project folder even when that default is a new worktree.
- `--wait` prints the reply and exits `1` on failure/stop or `2` when waiting for user input. Add `--json` for structured output including the thread ID.
- `configure` changes the next turn's model. Wait for idle before switching providers.
- `send` answers a pending question. Use `--fresh` for a new session after answering. Literal `/clear` here sends text.
- Use `t3 thread unsettle` or send a message to reopen.
