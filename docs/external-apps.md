# Use a bot as the backend of your application

Your application starts a bot as a child process and talks to it over stdin and stdout with [OMP's RPC protocol](https://github.com/can1357/oh-my-pi/blob/main/docs/rpc.md). The bot keeps its personality, memory, tools and saved conversations. omp-bots adds no server and no protocol of its own.

This page was checked against OMP 19.8.9 on Linux. [`tests/live/external-app.ts`](../tests/live/external-app.ts) repeats the main checks with a real model in a throwaway home directory.

## Try the example

1. Create a bot from **New bot → From template → Personal Assistant** with ID `ada`. Under **Permissions**, add `take_photo` to the custom tool allowlist.
2. In a checkout of this repository, run `bun install`, then:

```sh
bun examples/external-app.ts ada alice
```

[The example](../examples/external-app.ts) creates a conversation for the user `alice`, registers a simulated camera, asks the bot to use it and prints the reply as it arrives. It ends with the command that continues the same conversation.

## Start a bot

```sh
omp-bots run --agent ada --session SESSION_ID -- --mode rpc
```

Arguments after `--` go to OMP. Use OMP's client instead of parsing the protocol yourself:

```ts
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";

const client = new RpcClient({ command: ["omp-bots", "run", "--agent", "ada", "--session", id, "--"], customTools: [camera] });
await client.start();
await client.promptAndWait("What do you see in the kitchen?");
```

The client adds `--mode rpc`. OMP's source tree also has [Python, Go and Rust clients](https://github.com/can1357/oh-my-pi/tree/main/sdk).

| You want to | Use |
| --- | --- |
| Continue the bot's current conversation | Leave out `--session` |
| Start a conversation in the shared memory | `--new` |
| List conversations and their IDs | `omp-bots sessions --agent ada --json` |
| Stream a reply | `message_update` events with `text_delta` |
| Send a picture | `images` on `prompt` |
| Stop a reply and its running tools | `abort` |
| Know that background work has finished too | `session_settled` |
| Recover after a crash | Start the same `--session` again |

A conversation has one writer. A second process for the same session exits with status 3 before it sends anything. Different sessions of one bot run in parallel, one process each.

## Give each user their own memory

Conversations started with `--new` share one memory. For an application with several users, give each user a [space](sessions.md) and create their conversations in it. `createUserSession` in the example does this through `omp-bots manager-api`, the same actions Bot Manager uses. Within a space, every new conversation recalls that user's earlier ones and no one else's. Conversations opened later with `new_session` or `open_session` in the same process stay in the space.

Spaces separate what omp-bots recalls. They don't restrict tools:

- `read`, `grep`, `bash` and similar tools can open any file your account can, including other users' transcripts.
- With `read`, a bot can also look at other running OMP processes through `agent://PID`. Turn that off, and messaging with it, with `omp --profile ada config set task.crossInstance false`.
- `_shared/Owner.md`, SOUL and skills the bot writes belong to the bot, so all its users share them.

Keep the Personal Assistant's narrow tool list for a bot that serves several people. If they don't trust each other, run separate system accounts.

## Provide tools

Register your tools with `set_host_tools`, or `customTools` in the client. OMP sends `host_tool_call`, your application does the work and answers with text and images. Three things to know:

- A bot with **Custom** access must list the tool's name. **Conversation** and **Read-only** bots refuse application tools.
- Set `loadMode: "essential"`. Otherwise a bot that has `bash` gets the tool as a shell command, which works but is less direct.
- Register tools each time you start the process. They aren't saved with the conversation.

**Assisted** bots ask before each call. Over RPC the question arrives as an `extension_ui_request` with method `confirm`; answer with `extension_ui_response` and `confirmed`. Unanswered calls don't run.

## Let two bots talk

1. Give both bots `read`, `write` and `wait`.
2. Let each discover the other: `omp-bots bots colleagues ada`, then **Individual bots**. Bots with conversations in the same space find each other without this.
3. Start both processes. They need no terminal.

The bot finds its colleague's `agent://PID` address in its context and sends with OMP's `write` tool. The message wakes the other bot, which answers the same way. OMP accepts at most 20 messages in 10 minutes from one peer until someone prompts the receiving bot.

## What works and what is missing

| Capability | Status | Notes |
| --- | --- | --- |
| Saved conversations, resume, recovery after a kill | Works | `--session` |
| Streaming, pictures in and out, cancellation | Works | OMP RPC |
| Application tools | Works | List the names for a bot with Custom access |
| Personality and memory without a terminal | Works | Same as in a terminal |
| Messages between running bots | Works after setup | Tools and discovery, above |
| Workers, background jobs, waking a finished worker after a restart | Works | OMP `task`, `wait`, `agent://NAME` |
| Separate memory per user | Works after setup | One space per user |
| Learning skills | Works after setup | Below |
| Complete system prompt | Added here | [`systemPrompt: "replace"`](personality.md#replace-omps-prompt) |
| Everyday assistant | Added here | `builtin:assistant` template |
| Scheduled prompts without a terminal | Missing in OMP | Below |
| Messages to a bot that isn't running | Missing | Below |
| Skills per user | Missing in OMP | Below |

### Learning skills

```sh
omp --profile ada config set autolearn.enabled true
omp --profile ada config set autolearn.autoContinue true
```

Add `manage_skill` and `read` to a Custom tool list. The bot can then save a procedure when asked, and after a turn with at least five tool calls (`autolearn.minToolCalls`) OMP asks it privately whether something is worth keeping. The model decides: in four trials one produced a skill. The next conversation lists it. Leave `memory.backend` off; omp-bots already provides memory.

Skills belong to the bot's profile, so one user's procedure would reach the others. Only turn this on for a bot with a single user.

### Scheduling

OMP's `/schedule` works in its terminal interface only. Over RPC the text goes to the model as an ordinary message, and nothing is scheduled. `/loop` is available over RPC, but it repeats a prompt after each reply rather than at a time.

Let the application keep the schedule and send a `prompt` when it is due. Without a running application, a systemd timer or cron can run one turn in a saved conversation:

```sh
omp-bots run --agent ada --session SESSION_ID -- -p "Prepare the morning summary."
```

This exits with status 3 while the conversation is open elsewhere, so the job should retry later. The result is in the conversation the next time you open it.

**Proposal:** ask OMP to start its existing scheduler in RPC mode and accept `/schedule` there. It already stores scheduled prompts with the session. Nothing needs to be built in omp-bots.

### Messages to a stopped bot

The sender gets a failed receipt; nothing is stored. An application that manages both bots can start the recipient and send the message as a prompt. For information that can wait, [publish a finding in a shared space](teams.md), which the other bot can find later. Don't use the bot's `Inbox.md`: it is read as the owner's own words.

**Proposal, if applications need more:** an `omp-bots send` command that writes to a running bot's mailbox table in the existing registry and lets the extension deliver pending messages, marked as coming from a peer, at the next prompt. It would not start processes.

[All guides](../README.md#guides)
