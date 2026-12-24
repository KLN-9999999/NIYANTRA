# Niyantra

Windows desktop operator, **Phase 1 developer preview**. The release gate is closed. This is a working first implementation of a bounded set of desktop tools, not a general-purpose computer operator yet. See the [implementation plan and milestone status](docs/implementation-plan/README.md).

## Run from source

Use a standard Windows 11 x64 account with an interactive desktop, Node.js 24.9 or later, and the .NET 10 SDK. The workspace pins pnpm 10.34.10. Run the following in PowerShell from the project root:

```powershell
npx.cmd -y pnpm@10.34.10 install --frozen-lockfile
npx.cmd -y pnpm@10.34.10 dev
```

`dev` builds the native helper, Electron main process, preload and renderer, then launches the app. With pnpm on `PATH`, use `pnpm build` after changes and `pnpm start` to reopen an existing build. The first run needs network access to download the Windows SDK references, npm dependencies and Electron binary. Do not run as administrator.

## First task

1. Start with **Local mode**. No Sarvam key is required. In **Settings → Desktop**, enable inspection and control, select the allowed apps and approve the requested permissions.
2. Close unrelated Notepad windows first. Choose **Draft a note** or type `Write "Niyantra ready" in Notepad`. Review the exact text in the Windows confirmation dialog. A new blank editor must be identified before writing. The operator reads back the text and leaves the draft unsaved.
3. Open **Activity** for execution and verification records. Move the mouse or press a key to pause an active operation. Use **Resume** to recheck, **Stop** to cancel, or press **Escape twice** within 650 ms during an armed task. Input already delivered to an application cannot be undone by cancellation.

Other local commands include `Open Paint`, `Open Calculator`, `Calculate 24 × 18` and `Search for open-source code editors`. Calculator must be in Standard mode. Search requires a separately enabled, installed Edge or Chrome and explicit approval; it sends the query to Bing, even in local mode. The browser uses a new context, not a personal profile.

## Cloud and voice

- **Settings → Sarvam AI → Add key** opens a native masked Windows dialog. The application stores its own key in Windows Credential Manager. The renderer receives only configuration status. A stored key is not proof of API access.
- Enable Sarvam planning to send instructions, selected control metadata and necessary results to `sarvam-105b`. Its proposals use the same registered tools and approval policy as local commands. There is no model-controlled command line, arbitrary script, form submission or email-send tool.
- Enable window understanding separately for `gemma4`. An inspection requires confirmation. It sends one image of a supported application window, which may include document text. Do not approve confidential windows. This is not a continuous cloud video stream.
- Under **Voice**, select the microphone, language, optional mixed-language transcription, speaker and pace. **Voice** starts an explicit listening session with `saaras:v4`. `bulbul:v4-flash` can speak short progress and result messages. Use a headset to reduce feedback. Stop listening when finished; ordinary final transcripts can redirect the task.
- The app does not store raw microphone audio, video or screenshots by default. Task metadata and events are kept in local SQLite for seven days by default. Instruction and response retention is opt-in. **History** supports search, export and deletion. Exports and opted-in transcripts may contain sensitive text; they are not encrypted backups.

## Checks

With pnpm installed, use the following commands. Alternatively replace `pnpm` with `npx.cmd -y pnpm@10.34.10`. Run the graphical checks one at a time on an unlocked interactive desktop.

- `pnpm check` — type-check the renderer, main process, packages and tests.
- `pnpm test` — deterministic policy, agent, SQLite, speech and Sarvam transport tests. No live cloud calls.
- `pnpm test:windows` — use a temporary WPF test window to exercise Windows UI Automation, gate revocation, Windows Graphics Capture and JPEG decoding. Does not type in personal documents.
- `pnpm test:desktop` — after `pnpm build`, launch Electron in a temporary profile and verify the native handshake, idle permissions, restricted IPC, setup, settings, history and narrow layout.
- `pnpm test:browser` — run real Edge against intercepted search fixtures, without a public search.
- `pnpm test:live` — optional billable tests of all four Sarvam services. Supply `SARVAM_API_KEY` only to this test process. Uses synthetic content, a local Edge page and synthesized speech, not a personal desktop or microphone. Missing credentials produce skips.
- `pnpm test:notepad` — **dedicated disposable Windows account only**. Close Notepad, build, set `NIYANTRA_ISOLATED_TEST_PC=1` for the test process, and leave the mouse and keyboard untouched. This test grants only its fixed draft and leaves a real unsaved Notepad window open. Without that opt-in it skips.

## Package a preview

`pnpm package:win` builds the TypeScript application, publishes a self-contained Windows x64 helper and invokes electron-builder for a per-user NSIS installer in `release/`. To smoke-test the unpacked application, point `NIYANTRA_CANDIDATE` at `release\win-unpacked\Niyantra.exe` for `pnpm test:desktop`. An unsigned local build is for development only. Do not bypass Windows security warnings or distribute an unqualified build.

The current tool set is intentionally narrow: Notepad, Calculator, Paint, approved search, and limited inspection and highlighting. Windows 10, general arbitrary application input, stock Firefox, broad web interaction, file organization, Office and development workflows, speech hardware, human takeover under load and installer lifecycle qualification are not certified. [Phase 1 acceptance](docs/implementation-plan/README.md#phase-1-gate) remains mandatory before any companion work.