# Email Triage

Ask your AI assistant to sort your inbox. **You decide what moves.** Email Triage runs on your computer and gives you a review queue for Gmail, Google Workspace, and other IMAP accounts.

> “Find promotions older than six months. Keep receipts and anything I replied to. Show me the first 25 before we go any further.”

### Email Triage Tonight! · 2:41

https://github.com/user-attachments/assets/60e921bc-ca9b-473e-b093-903236e921af

[Watch with captions and chapters](https://remco28.github.io/email-triage/) · [Download the MP4](https://raw.githubusercontent.com/Remco28/email-triage/main/docs/media/email-triage.mp4) · [English captions](docs/media/email-triage.en.srt)

The mailbox is fictional. The review screen, confidence scores, and Undo demonstration are real. We still have no idea why Pants Warehouse emails Pat so often.

**[Try Pat’s inbox](https://remco28.github.io/email-triage/#demo)** in your browser. Adjust the confidence threshold, exclude a message, approve a batch, then undo it. The simulation uses preset scores and requires no account or installation. [Estimate scoring costs with Murray](https://remco28.github.io/email-triage/#cost).

[Get started](#get-started) · [How scoring works](#how-scoring-works) · [Privacy and permissions](#privacy-and-permissions) · [Install and remove shortcuts](#install-and-remove-shortcuts)

## What you can do

- **Find the biggest senders.** Count messages and group them by sender using headers before downloading any message bodies.
- **Review a batch of 1 to 1,000 messages.** Search by subject, sender, year, or attachment filename. Spot attachments at a glance (`📎` badges and a **with attachments** filter, fetched via IMAP `BODYSTRUCTURE` without downloading attachment bytes). Exclude items (**X**), send individual emails from an Archive or Label batch straight into a reusable **Manual Trash** batch (**D**), or dismiss the whole batch.
- **Read before you act (Reader).** Open any staged batch in **Reader** for a full-height reading view with full HTML and embedded images (scripts, 1×1 tracking pixels, and remote images blocked by default, with a one-click option to load remote images per email or always). Press **X** to keep an email out of the batch, or **D** to divert it to **Manual Trash** (on Archive/Label batches) or move it to Trash immediately with Undo (on Trash batches).
- **Slow-triage random mail (Shuffle).** Open **Shuffle** to surface random emails from your local header cache with zero AI tokens across four lenses (**Worth a Look**, **On This Day**, **5+ Years Ago**, **Surprise Me**) in Inbox or All Mail. Archive (**E**), apply or create nested labels from the searchable **Label…** picker (**L**), or Trash (**D**) one message at a time — all with Undo.
- **Organize mail.** Archive old newsletters, label travel confirmations, or move promotions to Trash. On Gmail you can also rename and nest labels. Archive and Label + Archive apply to Inbox messages.
- **Check the result.** Open **History & Undo** to see what succeeded, inspect failures, or undo a batch. Undo depends on the messages still being available on the server.

[![Review Queue with a batch of 24 offers, per-message confidence scores, and a preview explaining the selected email’s 93% score](docs/media/review-queue.png)](docs/media/review-queue.png)

In the demo, Pat keeps one offer, moves the other 23 to Trash, then restores all 23. In the queue, use **J** and **K** to move between messages and **X** to exclude or restore the selected one.

## Get started

You’ll need [Bun](https://bun.com/docs/installation), Git, an account that accepts IMAP sign-in over TLS, and an assistant that supports the Model Context Protocol (MCP). The app includes connection instructions for T3 Code, Claude Code, Codex, and Antigravity. A Google Decisions API key is optional.

**Start the app yourself in a terminal you control.** It prints the code that unlocks mailbox actions. Keep that code, your app password, and any API keys out of chat.

```sh
git clone https://github.com/Remco28/email-triage.git
cd email-triage
bun install --frozen-lockfile
bun run build:ui
bun run src/cli.ts serve --open
```

1. **Unlock the review screen.** Enter the **Human UI Unlock Code** printed in your terminal. If the browser doesn’t open, visit <http://127.0.0.1:4820>.
2. **Add your mailbox** in **Accounts & Keys**. For Gmail, use your email address and a [Google app password](https://myaccount.google.com/apppasswords). This requires 2-Step Verification. Some managed accounts [restrict app passwords](https://support.google.com/accounts/answer/185833?hl=en). For another provider, enter its IMAP host, TLS port, and IMAP credentials.
3. **Choose how to classify mail.** You can start with your assistant alone. To use Google Decisions, enter a Gemini API key in **Accounts & Keys** after reviewing [what gets sent](#privacy-and-permissions).
4. **Connect your assistant.** Open **Connect Agent (MCP)**, select your client, and follow the generated instructions. Leave the app running while you work.

### Try a small batch first

Paste this into your connected assistant, then pick a newsletter you recognize from the list.

> Count messages in my Inbox from the past year. Use headers only and show me the five most frequent senders. Wait for me to pick one. Then stage up to 10 of its oldest newsletters for Archive.

Open **Review Queue** to inspect the proposed batch. Only approve it if you want those changes. You can dismiss it without moving any mail.

Press **Ctrl+C** in the original terminal to stop the app. Next time, run `bun run src/cli.ts serve --open` from the repository. After pulling updates, repeat the dependency install and UI build.

## How scoring works

With the optional **Google Decisions API**, your assistant can turn a request into specific questions and set a confidence threshold. The demo uses three checks for old promotions.

| Question | Required answer | Example confidence |
| --- | --- | ---: |
| Is this a promotion? | Yes | 93% |
| Is this a receipt? | No | 99% |
| Did I reply? | No | 100% |

The lowest confidence is **93%**. All three answers match, so the message clears the demo’s 90% threshold. A renewal notice that also advertised a discount scored 80% on the promotion question. The app flagged it for closer review and the assistant left it out of the batch.

You can ask for different questions, a higher threshold, or a smaller batch. A score describes the model’s confidence in its answers. It can be wrong, and it never approves a mailbox action.

**Cost.** Email Triage has no subscription fee. Your assistant and API provider may charge separately. The commercial’s 30¢ example assumes 10,000 messages averaging 300 input tokens each, including instructions and message context. At [Google’s listed rate for Gemini Decision 2](https://aistudio.google.com/docs/pricing#gemini-decision-2) of $0.10 per million input tokens, that’s $0.30 for scoring alone. The app shows an estimate of Decisions usage for your account.

## Privacy and permissions

| Component | What it can access |
| --- | --- |
| Local app | Connects to your mail server. Stores headers, rules, batch history, and temporary previews in a local SQLite database. Remote images are blocked by default across Review Queue, Reader, and Shuffle (embedded `cid:` images display locally; you can load remote images per email or opt in to auto-load them in Reader & Shuffle). Full Reader HTML is never saved to SQLite. |
| Connected assistant | Can read synced metadata, request message snippets and thread history, manage its own sender rules, and stage batches. Your assistant’s provider may receive this content. |
| Google Decisions (optional) | Receives the scoring instructions, message metadata, thread context, and, by default, a short body snippet for messages it evaluates. Ask for header-only scoring to omit snippets. |

**Approval and reading are separate.** Connecting an assistant gives it read access before you approve any batch. The MCP tools cannot execute or undo mailbox changes. Those controls require an unlocked review session. This separation assumes you trust the software running under your operating system account.

**Trash has additional checks.** The app requires a known Trash folder and a complete, unfiltered sync of Sent headers. It checks for replies, protected senders, and sensitive content before moving messages. These checks can miss things. Email Triage moves mail to Trash and offers no permanent-delete command. Your mail provider can still empty Trash.

**Local storage.** The app listens on loopback. Credentials use Windows DPAPI, the Linux desktop keyring when available, or an encrypted local vault with a separate key file. The SQLite database is separate from that credential store. Treat it as private mail data. Previews expire by default after 24 hours. **Accounts & Keys → Purge ephemeral body cache** clears them early and leaves headers and history in place.

## Install and remove shortcuts

The quickstart works without an installer. These optional scripts create launchers pointing to your checkout, so keep the repository in place. Run them from the repository root after installing dependencies and building the UI.

| Platform | Install | Uninstall |
| --- | --- | --- |
| Linux / WSL2 | `bash scripts/install-linux.sh` | `bash scripts/uninstall-linux.sh` |
| Windows PowerShell | `.\scripts\install-windows.ps1` | `.\scripts\uninstall-windows.ps1` |

On Windows, open **Email Triage** from the Start menu and choose **Show Unlock Code** in the tray menu. Use `-NoStartMenu` during installation to skip the shortcut.

<details>
<summary>Files created and data removal</summary>

| Platform | Default locations |
| --- | --- |
| Linux / WSL2 | Launchers in `~/.local/bin`, configuration and install ledger in `~/.config/email-triage`, database in `~/.local/share/email-triage` |
| Windows | Launchers in `%LOCALAPPDATA%\EmailTriage\bin`, data and install ledger in `%LOCALAPPDATA%\EmailTriage`, optional Start menu shortcut |

The uninstallers use `install-ledger.json` to locate installed launchers and preserve user data by default. To also remove the default local data and configuration, pass `--purge-data` on Linux or `-PurgeData` on Windows. This removes local history needed for Undo. It does not reverse mailbox changes. If you used `--data-dir`, manage that custom directory separately.

</details>

## Development

```sh
bun run typecheck
bun run build:ui
bun test
```

The tests use mock mail servers and synthetic messages. See the [MCP tool schemas](src/mcp/schemas.ts), [agent workflow](src/mcp/stdio-bridge.ts), [scoring logic](src/decisions/client.ts), and [message protection checks](src/shared/protection.ts).

<details>
<summary>MCP tools and batch limits</summary>

| Task | Tools |
| --- | --- |
| Discover and sync | `list_accounts`, `list_folders`, `imap_count_messages`, `sync_headers_batch` |
| Explore the cache | `cluster_senders`, `list_cached_messages`, `inspect_thread_history` |
| Classify and preview | `evaluate_with_decisions`, `fetch_ephemeral_snippets`, `purge_ephemeral_cache` |
| Prepare changes | `manage_sender_rule`, `stage_action_batch`, `stage_label_rename`, `get_staged_batches` |

Evaluate up to 500 messages per call. Set `intended_action` and specify which answers qualify using `act_on`. Combine qualifying results into review batches of up to 1,000 messages. Use `warm_ui_only: true` with `fetch_ephemeral_snippets` to prepare previews without returning their text to the assistant.

</details>
