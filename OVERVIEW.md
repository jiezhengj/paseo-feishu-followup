# What it does

Feishu Follow-up and Inbox brings two things that are easy to miss in Feishu and Lark into Paseo:

- When you have an agent wait for a reply in a group chat, a direct message or a topic, the plugin wakes the originating session as soon as a new reply arrives, so the agent does not have to keep polling.
- Direct messages and group mentions you receive are collected in an inbox in the Paseo sidebar, where you can mark them done, ignore them, or dispatch them to a Paseo session.

The plugin itself only reads messages. It never sends, replies to, recalls or deletes any Feishu content on your behalf. Only after you explicitly allow direct replies for a group may a woken agent reply to that group through `lark-cli`, under the authorization you granted.

# How it works

The plugin reaches Feishu through the read-only commands of the official `lark-cli`, always acting as the user identity. It registers no bot, uses no browser automation and calls no unofficial protocol.

A directed follow-up can be created by an agent explicitly, and is also attached automatically after an agent sends a Feishu message with the official `lark-cli`. On creation the plugin records the message baseline at that moment, then checks the same conversation or the same topic for new messages at the configured interval. When a new reply is found, the plugin sends a summary of it to the target Paseo session and records the message ids it has already reported, so nothing wakes the session twice. The automation only accepts real send commands (`+messages-send` and `+messages-reply`); `--dry-run` does not count as sending, and messages sent by a bot identity are not followed. A follow-up only wakes on replies from a person, so bot replies do not trigger it.

The inbox runs independently and searches direct messages and group mentions at another interval. Its search window overlaps the previous check slightly, and the plugin deduplicates by message id, so repeated runs do not create duplicate entries.

Both kinds of data live in the plugin data directory on this machine. Like other local Paseo data, the state files are never uploaded to any server.

# Setup

Install the official `lark-cli` first and sign in once with your user identity. The plugin runs `lark-cli` user-mode commands, and app permissions granted by a tenant administrator are no substitute for a user sign-in.

Once signed in, confirm three things on the plugin settings page in Paseo:

1. The `lark-cli` path. It defaults to `lark-cli`; if it is not on PATH, enter an absolute path.
2. The `lark-cli` profile name. Leaving it empty means no `--profile` is passed and the machine default is used; fill it in only if you really use several profiles.
3. Click test connection. The plugin runs `whoami` and shows the current user name and open_id to confirm the identity and the sign-in state.

Three more things are worth knowing:

- When the profile name is empty the plugin passes no `--profile`, so `lark-cli` uses its own default profile; run `lark-cli config show` to see which one that is.
- `lark-cli whoami` without `--as user` shows the app/bot identity, so seeing "signed in" there does not mean the user identity is signed in. The plugin only ever uses the `--as user` identity, so make sure `lark-cli --profile <name> auth login` has been completed once on the target profile (omit `--profile` when using the default profile).
- On Windows an npm global install only provides a `lark-cli.cmd` shim. The plugin resolves it and runs it through node; if that still fails, put the full path to `lark-cli.cmd` (or `lark-cli.exe`) in the `lark-cli` path field. `where lark-cli` prints that path.

If the test connection reports that the token is not ready, sign in as the user again.

# Settings

## Directed follow-up

- Enable directed follow-up: when off, no follow-up is checked and no scheduled task runs.
- Check interval: 15 seconds to 3600 seconds, default 60 seconds. Requests are only made while a follow-up is active.
- Timeout notice: when on, a follow-up that gets no new reply within the configured duration is reported once to the originating session and marked as timed out, and is not reported again.
- Timeout duration: 1 hour to 720 hours, default 72 hours.
- Auto-close when idle: off by default. When on, a follow-up that has received replies but stayed quiet longer than the configured duration is reported once to the originating session and marked as ended. Duration is 1 hour to 720 hours, default 24 hours.
- Reply limit: on by default. Once the accumulated wake-ups reach the configured count, the plugin notifies the originating session once and marks the follow-up as ended, noting that it can be resumed from the panel if needed. Count is 1 to 200, default 10.
- Resume a follow-up: ended or timed out follow-ups stay in the history. Click Resume follow-up on the card to start waiting again, which resets the count and the timeout flag with it.

An agent can also call four tools directly: create a follow-up, close a follow-up, list follow-ups, and read the inbox. When creating a follow-up the agent may name the target session; without one it defaults to the parent session that made the call, so notices do not land in the wrong place in sub-agent scenarios.

The wake-up prompt states the goal of the current follow-up and reminds the agent to call the close tool once the goal is reached or the conversation has wound down. Whether to end is the agent's judgement; the plugin does not interpret the conversation itself.

Only one active follow-up exists per conversation or per topic at a time. Registering again with the same target session only updates the name; with a different target session the old follow-up is marked as ended and kept in the history, and the new one points at the new session, so earlier records are never silently overwritten.

### Automatic follow-up

After an agent sends a Feishu message with the official `lark-cli` in a session, the plugin creates a follow-up for that session automatically, targeting the Paseo session that made the send. The card is labelled Auto follow-up after send. It is created when the turn ends, so a few minutes can pass between the send and the follow-up: calling `watch_feishu_followup` right after sending makes it effective immediately (it is idempotent), which is worth doing when the reply needs to wake the session mid-turn. When a conversation already has an active follow-up owned by another session, the follow-up is handed over to the session that sent last instead of being skipped.

- Auto follow-up after send: on by default. When off, a follow-up is only created when an agent calls `watch_feishu_followup` explicitly.
- Also follow the whole group when sending in a group: off by default. It applies to ordinary groups only; when on, sending a message in a group follows the whole group chat.
- Direct message: follows the whole direct conversation, named after the other person.
- Topic group: always follows only the topic the message was sent in, preferring the root message id as the topic handle. Without a topic handle it skips the follow-up rather than falling back to following the whole group.
- Ordinary group: no automatic follow-up by default; once Also follow the whole group when sending in a group is on, the whole group is followed. If the message clearly replies in a topic, only that topic is followed, regardless of that switch.
- No second follow-up is created while one is active for the same conversation or topic and owned by the same session; a follow-up held by another session is taken over (closed and kept in the history, with a new one for the sender that inherits what the old record already knew, so the colleague's replies are neither lost nor pushed twice); ended or timed out follow-ups can be created again.
- Closing or archiving the session that owns a follow-up releases it back to the history, so no follow-up is left on a session that can never be woken.
- After a send is first recognised the conversation type and name are filled in, falling back to the details carried in the message when they cannot be read.

## Silencing a conversation

Ending a follow-up only means this reply is no longer awaited; the conversation keeps being collected under the normal inbox rules. If a group only produces noise over time, it can be silenced on its own:

- Silence on the inbox card offers 24 hours or a permanent silence.
- While silenced, messages from that conversation do not enter the inbox and do not trigger auto triage.
- A 24 hour silence resumes collection automatically when it expires; a permanent silence has to be lifted by hand.
- The Silenced conversations group on the settings page lists the currently silenced conversations with their expiry, and each can be lifted in one click.

Silencing only affects inbox collection; it deletes no stored entry and does not affect any follow-up that is still active.

## Workspace bindings

When a group needs long-term follow-up, bind the group to a Paseo session, and the binding stays in place:

- Triggers: wake the bound session on a group mention is on by default; wake the bound session for messages that do not mention you is off by default. The two switches are independent.
- Reading a bound group: bound groups are always checked separately, so even with the global group activity switch off, new messages in that group are fetched according to the binding.
- Full trace: messages in a bound group enter the inbox first and then wake the session. Entries that were delivered and handled record the session they went to, so they can be traced under Handled.
- Reply mode: draft only by default, where the agent hands you a draft to confirm. Only when direct replies are allowed does the agent send content to the group through `lark-cli` under your authorization and report back in the session.
- Trigger scope: a wake-up does not also trigger global auto triage, so the same message is not handled twice.
- Management: a group message card in the inbox lets you bind, adjust or unbind directly. The Workspace bindings group on the settings page lists every binding, where each can be enabled, disabled, changed or removed.
- After unbinding or disabling, the group returns to the ordinary inbox rules and no longer wakes any session.

## Inbox

- Enable the inbox: when off, no messages are fetched.
- Check interval: 30 seconds to 3600 seconds, default 180 seconds.
- Include direct messages: whether one-to-one direct messages are collected.
- Include group mentions: whether messages in groups that explicitly mention you are collected.
- Include group messages that do not mention you: off by default. When on, ordinary group activity is also collected as low-priority entries that are recorded only and never trigger auto triage.
- Group allowlist: optional. Enter group name keywords or group ids separated by commas or newlines. Empty means all groups are collected; when filled in, only matching groups are kept.
- Filter bot messages: ignore messages sent by bots or apps.
- Retention: 1 day to 90 days, default 7 days; expired entries are cleaned up when the state is read.
- Auto triage: off by default. When on, each new high-priority message is handed once to a designated session or to a newly created triage session. Without a configured target it never fires and consumes no model quota.
- Keep following up when dispatching: checked by default in the Dispatch to an existing session and Handle in a new session dialogs. When checked, the plugin creates an active follow-up for the conversation involved in the dispatch, pointing at the target session, so later replies wake that session without a manual registration. Unchecking it dispatches only this one message.
- Follow-up baseline: a follow-up created by a dispatch anchors on the dispatched message; anything earlier in the conversation counts as read and only later replies wake the session. If reading the history fails, it falls back to the dispatched message as the sole baseline, so old messages are never pushed as new replies.
- Manual triage: Triage to-dos with AI on the panel first uses the target from the settings; when none is configured it opens a picker right away so you can choose a session, an agent template, or a provider and model on the spot, without filling in ids on the settings page first.
- Dedicated triage model: you can pick an agent template that already exists in Paseo, or name a provider and model separately, so the light to-do sorting runs on a cheaper model or one with more quota. This choice affects only the to-do triage itself and is unrelated to which project session the message is dispatched to afterwards.

The inbox has three priority levels: direct messages are high, group mentions are normal, and group discussions that do not mention you are low. When one message appears both as a mention and in the ordinary group results, only the normal entry is kept, so it is neither duplicated nor downgraded. Messages already reported by an active follow-up do not enter the inbox again.

The sidebar dot counts only pending high and normal messages. Low-priority group activity still enters the inbox and can be viewed separately under the Group activity filter, without turning the sidebar into a source of noise.

The inbox list is in reverse chronological order, with the newest message on top. Messages fetched in the same check share one timestamp, so they are ordered by the Feishu message time itself, which also puts the newer ones first within a batch.

## Catch-up after offline time

After Paseo has been closed or the computer asleep for a while and then reopened, the plugin can catch up on the messages it missed:

- Catch up on startup: on by default. When off, reopening skips the gap and fetches no history.
- Catch-up limit: 1 hour to 168 hours, default 24 hours; a longer gap is only caught up for the most recent part.
- Catch-up scope: three separate switches for direct messages, group mentions and group activity, independent of the daily inbox switches.

Catch-up only runs when startup detects a clear time gap. Normal online polling still follows the inbox's own interval and scope.

## Visible indicators in the UI

The workspace list on the left and the area above the session input show native badges and a native pill, so you can see at a glance what is being watched:

- Workspace list: when the workspace has active follow-ups or enabled workspace bindings, it shows `飞书` (Feishu) or `飞书 N`; with bindings only it shows `群绑 N`. Nothing is shown when there is nothing to watch.
- Session input: if the current session has active follow-ups or workspace bindings, it shows `飞书跟进` (Feishu follow-up) or `飞书跟进 · N`. Opening it shows the target and reply count of each follow-up, the bound groups and their trigger policy, and lets you end a follow-up or remove a binding directly.
- Colour: the success colour normally; when a follow-up has timed out unhandled or the connection is failing, the workspace badge switches to the warning colour.

With nothing being watched, neither is rendered, so no interface space is taken.

## Quiet hours

- Enable quiet hours: pause inbox fetching during the configured window.
- Start and end time: 24 hour clock, crossing midnight is supported, for example 22:00 to 09:00.
- Pause follow-ups during quiet hours: off by default. When on, follow-up checks pause as well and resume automatically when the window ends.

# What it reads

The plugin reads only the following:

- The identity of the signed-in user, used to tell your own messages apart.
- Recent messages of the single conversation a follow-up watches, to decide whether there is a new reply.
- Direct messages and group mentions from the recent time window, plus ordinary group activity once enabled in the settings, to fill the inbox.
- Recent messages of bound groups, read separately according to the binding even when the global group activity switch is off.
- On startup, when a clear time gap exists, the same three kinds of messages within that window, limited by the configured catch-up cap.
- Optionally the read state of messages. When that interface is unavailable the plugin skips it, without affecting other features.

The plugin does not read contacts, calendars, documents, cloud drive or any other data unrelated to messages.

# Privacy and data

- All follow-ups, inbox entries, cursors, seen message ids and the silenced conversation list are stored in Paseo's plugin data directory on this machine, with file permissions that only the current user can read and write.
- When waking a session, the plugin writes the sender's display name and a summary of the message body into the prompt. That content enters the corresponding Paseo session and follows that session's own model and logging policy.
- Plugin logs record only troubleshooting information such as conversation ids and error causes, never full message bodies.
- The plugin sends no Feishu messages, so it never replies to anyone in your name.

# Limitations

- `lark-cli` must be installed on this machine and the user sign-in must stay valid. Once it expires, follow-ups and the inbox stop updating, and test connection reports it.
- It covers only the search capabilities the official `lark-cli` exposes. History beyond the search window is not backfilled.
- By default the inbox covers only direct messages and group mentions. Ordinary group activity has to be enabled by hand and can be narrowed with the allowlist.
- Catch-up is bounded by the time limit; history beyond it is not backfilled.
- Auto triage does a single light pass and never replies for you in Feishu.
- Idle closing and the reply limit rely on the reply times and wake-up counts recorded by the plugin; they do not analyse message meaning. Whether a follow-up should end remains the agent's call.
- Silencing works per conversation, not per message or per topic. Silencing also suspends the binding triggers of that group.
- A workspace binding applies to a whole group and ignores topics; each group can be bound to only one session.
- Allowing direct replies is an authorization choice; the plugin still sends nothing itself, and actual sending depends on the woken agent's call.
- The template or model used for to-do triage only decides who sorts these messages; the dispatch target is still the session or workspace chosen at each operation.
- Manual triage and auto triage read only the inbox entries already stored by the plugin and never widen the Feishu read scope.
