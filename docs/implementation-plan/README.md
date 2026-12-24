# Niyantra desktop implementation plan

**Phase 1: in progress. Release gate: closed. Phase 2: locked.**

The first desktop preview runs on Windows 11. See [setup, permissions and test commands](../../README.md). The status beneath each milestone describes the current implementation. The remaining lists and exit criteria are the target, not a statement that all those behaviors work.

Niyantra will let a user describe an outcome by voice or text, watch the agent operate their Windows desktop, correct it mid-task and take control immediately. The reference is the requested observable behavior of Skydive, not its private implementation, assets or branding. Feature parity is an evaluation goal, not a claim.

**First end-to-end milestone:** type “Open Notepad, create a new document, type `Niyantra ready` and leave it unsaved.” The agent must locate the editor, show its intended action, enter the exact text and read it back independently. Repeat while moving the physical mouse before typing: the agent must pause and leave the editor untouched. A model reply or successful input API call is not proof.

[Architecture](#architecture) · [Build order](#build-order) · [Workflow acceptance](#workflow-acceptance) · [Testing](#testing) · [Performance](#performance) · [Windows release](#windows-release) · [Phase 1 gate](#phase-1-gate)

## How to track progress

Each milestone is a work package. Its status applies to every listed feature until a feature gets its own status and evidence. Start testing in the milestone that introduces a capability; do not defer safety or integration tests until packaging.

- **Not implemented:** no working product path.
- **Partially implemented:** part of the path exists, but a required behavior is missing.
- **Implemented but partially tested:** the path exists, but platform, live-service or acceptance evidence is incomplete.
- **Fully implemented and tested:** the required checks passed on identified builds and environments, with links to evidence.

Record test outcomes separately as `NOT RUN`, `BLOCKED`, `FAILED` or `PASSED`. Record the commit, build, OS, app/model versions, test ID, expected result, actual result and sanitized evidence. A mock, skipped case or screenshot of the UI cannot certify a live integration.

## Architecture

Use one TypeScript workspace and a small C# Windows helper. Keep Windows-specific operations behind interfaces, but build only the Windows implementation. The following directories exist; their descriptions include planned responsibilities.

- `apps/desktop/` — Electron main process owns session lifetime, trusted dialogs, permissions and worker supervision. A narrow preload bridge serves a React, Vite and Tailwind CSS interface and a separate read-only overlay.
- `packages/contracts/` — versioned runtime schemas for IPC, tools, observations, task events, approvals and evidence. Generate TypeScript types and validate compatible C# fixtures from the same definitions.
- `packages/agent/` — task state machine, turn coordination, context, planning, single-action scheduler, recovery and final verification. No Electron or Win32 imports.
- `packages/policy/` — deterministic authorization, exclusions, scope, risk, approval expiry, redaction and dispatch checks. The planner cannot change the policy.
- `packages/sarvam/` — independently testable chat, vision, transcription and speech clients with injectable transport, clock, credential source and cancellation. No UI or desktop permissions.
- `packages/observation/` — `DesktopObservationService`, change detection, frame selection, visual provider interface and versioned `ScreenStateManager`.
- `packages/automation/` — `DesktopAutomationEngine`, typed tool registry, native adapter, `BrowserAutomationService` and `ActionVerificationService`.
- `packages/voice/` — live audio pipeline, speech detection, partial/final turn handling, playback queue and interruption.
- `packages/storage/` — SQLite migrations, transactional task journal, preferences, history, retention and sanitized diagnostics.
- `native/Niyantra.Windows/` — standard-user C# helper for Windows Graphics Capture, UI Automation (UIA), Win32 input and windows, physical takeover, native credential entry and audio devices.
- `tests/` — protocol fixtures, native test app, local browser fixtures, isolated workflow data, Windows system tests and release acceptance runs.

### Control boundaries

1. The UI submits **intent**, pause, resume, stop and settings requests. It cannot dispatch tools, load arbitrary URLs, read credentials or send arbitrary IPC messages. Render model and page text as untrusted data.
2. The agent proposes a **single typed action**. The trusted broker in Electron main resolves targets against current observations, applies policy, obtains any approval and issues a short-lived execution permit. Only the broker can dispatch.
3. The native helper and Playwright worker accept bounded requests from the supervised application only. Use private, access-controlled local IPC with a protocol handshake, message size limits, deadlines and parent-liveness checks. No listening network service.
4. The helper can revoke input locally without waiting for Electron, the model or SQLite. A stalled UIA provider or API call must not block the stop path. Losing the supervisor or input monitor disarms automation.
5. Results return as evidence, not instructions. The verifier compares fresh state with the user’s objective. Only then may the UI announce success.

### Contracts to implement first

- `Observation`: observation ID, capture time, permission scope, window/tab identity, layout revision, element references and permitted facts. Images stay in a short-lived local buffer referenced by ID.
- `ActionProposal`: registered tool name, bounded arguments, observed target reference and expected effect. The broker attaches the task revision, action ID and observation ID; the model cannot supply its own grant or risk decision.
- `ExecutionPermit`: one action, one resolved target, current authorization revision, approval reference if required and a deadline. Recheck immediately before the side effect, including after browser waits. Discard stale permits.
- `ActionResult`: dispatch status, observed effect, evidence references and any error. Keep “submitted” distinct from “verified” and “unknown.”
- `TaskEvent`: ordered sequence number, session/task IDs, revision, state, timestamp and sanitized summary. Drive the activity view, overlay and history from the same events.

For example, if the Notepad editor loses focus between selection and typing, abort the proposed input, record `target_changed` and inspect again. Never type the pending text into the newly focused window.

## Build order

The critical path is M0–M6 for the first verified typed task, M7–M10 for the complete desktop experience, then M11–M12 for qualification and release. Human takeover and permission checks precede the first real input. Each exit condition is a prerequisite for enabling the next capability outside a test fixture.

### M0 — Qualify the Windows stack

**Status: Partially implemented.** Windows 11 x64 build 26200, Node 24.9.0, .NET SDK 10.0.100 and Electron 45.8.2 exercised. SQLite loaded in Electron. Windows 10, alternate displays and credentialed provider qualification remain open.

- Pin a supported Node.js LTS, pnpm, Electron, TypeScript, Vite, React, Tailwind, Playwright, SQLite driver, .NET LTS SDK and Windows SDK. Record versions, licenses, lockfiles and reproducible build prerequisites.
- Provision interactive, non-administrator Windows 10 and Windows 11 x64 test machines with disposable accounts, working audio, one and two monitors, mixed DPI, browsers and representative desktop applications. Include a physical machine for takeover and microphone tests.
- Prove capture, UIA readback, native input cancellation, SQLite loading under Electron and helper startup from a packaged directory. Use a disposable local test window. Document permissions, supported OS builds and failure modes.
- Confirm Sarvam account access, model availability and spending limits with small opt-in tests using synthetic data. Record missing credentials or entitlements as blockers, not mock successes.

**Compatibility decision:** [Playwright lists Windows 11+](https://playwright.dev/docs/intro#system-requirements) for desktop Windows, and [retail Firefox is not its patched Firefox](https://playwright.dev/docs/browsers#firefox). Use native UIA and visual interaction for stock Firefox, existing unmanaged windows and Windows 10 where Playwright is unsupported. Test that path separately. [Windows 10 Home and Pro reached end of support](https://learn.microsoft.com/en-us/lifecycle/products/windows-10-home-and-pro); identify the serviced Windows 10 configurations to qualify. Do not silently drop Windows 10 or pin insecure dependencies to claim support.

**Exit:** record a working or blocked result per OS, browser route, native capability and provider. Resolve incompatible dependencies before committing to distribution.

### M1 — Build the Electron shell and trusted settings

**Status: Implemented but partially tested.** The Electron launch test covers a new profile, default-deny settings, IPC rejection, history and a narrow window. Live key entry, removal and first-run consent still require supervised tests.

- Create the workspace, strict type checks, linting, unit runner and a clean Windows build. Package only local renderer assets. Follow the [Electron security checklist](https://www.electronjs.org/docs/latest/tutorial/security): sandbox renderers, isolate context, disable Node integration, enforce a restrictive CSP, validate IPC sender and payload, and deny unexpected navigation, popups and permissions.
- Build a compact command window with an instruction field, current objective, live state, activity view and persistent controls. Keep unavailable capabilities disabled with an explanation. Do not display fabricated activity.
- Implement first-run disclosure: Sarvam receives relevant prompts, selected redacted images, listening-session audio and text for speech. Obtain separate grants for capture scope, accessibility inspection, automation, microphone and cloud processing. Enforce in-app consent even where Windows has no separate prompt. Respect OS denials and provide revocation.
- Open a **native masked dialog** to add, replace or remove a Sarvam key in Windows Credential Manager. Suspend observation during entry. Only the trusted provider process may retrieve the stored key; Electron renderers see configured/validation status, never the key, including during setup.
- Initialize the SQLite schema and event journal before actions are enabled. Show a visible capture/listening indicator even if the optional annotation overlay is disabled.

**Exit:** launch as a standard user; configure and remove a test credential; verify that denial, revocation and a disconnected helper prevent the corresponding actions. Confirm that the key is absent from renderer state, IPC to renderers, diagnostics and SQLite.

### M2 — Establish native observation and human control

**Status: Partially implemented.** The native self-test covers a WPF fixture, UIA, capture of its window and revocation before input. Physical takeover, double Escape under load, multi-display capture, region selection and full tree collection remain unqualified or missing.

- Implement `ScreenCaptureEngine` with [Windows Graphics Capture](https://learn.microsoft.com/en-us/windows/uwp/audio-video-camera/screen-capture). Let the user grant a window or display; compose the virtual desktop only from authorized displays. Support active-window capture and bounded region crops. Handle resize, minimized windows, display changes, lock and capture loss.
- Implement `ActiveWindowTracker`, `WindowChangeDetector` and `AccessibilityTreeCollector` using foreground/window events and [Windows UI Automation](https://learn.microsoft.com/en-us/windows/win32/winauto/uiauto-uiautomationoverview). Collect process/window identity, title, role, control type, name, permitted value, bounds, focus, enabled state, parent and child IDs. Bound tree depth, node count and query time. Never read password values.
- Establish one physical-pixel coordinate space for the virtual desktop. Track per-monitor scale, negative origins, crop offsets, rotation and display-layout revision. Convert to Electron device-independent pixels only when drawing. Invalidate targets on layout changes.
- While armed, detect physical mouse movement, buttons, wheel and keyboard activity locally. Distinguish Niyantra’s own injected events; ambiguous external input pauses automation. Retain no typed keys or physical input history. Recognize double Escape and a configurable emergency shortcut locally, including while paused.
- Use a dedicated cancellation path and short, interruptible input batches. On takeover, revoke dispatch, clear pending actions, halt browser work, release only agent-held keys/buttons and enter `PAUSED`. Never move the cursor back. Stop cancels the task; resume requires explicit user action and fresh state.

**Exit:** verify correct targets on mixed-DPI displays, loss of capture on revocation, and no further action dispatch after takeover. Repeat with the UI thread busy, network offline and a test drag in progress. Already delivered OS events cannot be recalled; reconcile their effects.

### M3 — Implement tools and enforce permissions

**Status: Partially implemented.** Six schema-validated tools cover supported app launch, new Notepad drafts, bounded arithmetic, approved search, window inspection and highlighting. Arbitrary desktop actions, file changes, unrestricted text entry, and high-risk submissions are unavailable. The test for real Notepad requires a dedicated interactive account.

Define each tool with an input schema, allowed scope, timeout, preconditions, side-effect class, cancellation behavior, expected postcondition and result schema. Reject unknown fields, unbounded strings, stale targets, ambiguous windows and out-of-scope paths. Do not expose general shell, script execution, arbitrary browser evaluation or raw IPC tools.

- `ApplicationLauncherService` and `WindowManagementService`: resolve installed app identities without model-supplied command lines; enumerate, launch, focus, minimize, maximize, restore and close specific windows. Handle unsaved changes explicitly.
- `AccessibilityInteractionService`: prefer UIA patterns such as invoke, select, expand, toggle, scroll and set value. Re-resolve the element immediately before dispatch; require a unique, enabled target.
- `MouseControlService`: move, left/right/double click, hold, drag, drop and scroll by element or validated point. Check hit target, foreground window and bounds before coordinate fallback.
- `KeyboardControlService` and `ClipboardService`: support Unicode entry, navigation, function keys, approved key combinations, tabs, select-all, copy/paste, undo and redo. Avoid the clipboard by default; never send its contents to a model implicitly. Do not overwrite a user clipboard change on cleanup.
- `ScreenCaptureService` and `ActionVerificationService`: offer scoped observations and fresh readback. Check actual effects even when [SendInput](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-sendinput) reports success. Respect Windows integrity boundaries; do not elevate or bypass secure desktops.

#### Permission policy

- **Low:** inspect an authorized surface, open a known app, navigate, select or search within the agreed task. Allow within the active grant.
- **Medium:** modify documents, move files, create folders or edit ordinary settings. Preview the change and request approval unless an explicit, bounded task grant already covers it. Recheck collisions and scope.
- **High:** permanent deletion, sending, publishing, purchases, sensitive uploads, consequential submissions, installation, privileged operations and security changes. Require a separate, explicit confirmation for the exact effect. Unsupported or elevated operations remain manual even if approved.
- **Denied:** excluded apps, secret collection, authentication or permission bypass, arbitrary command execution and attempts to automate Niyantra’s own approval controls. Pause for the user at sign-in, MFA, protected prompts or uncertain targets.

Classify the **effect**, not the tool name. Enter in a message box, a click on “Send” and a keyboard shortcut may have the same consequence. Do not allow typing into a command surface to circumvent the tool policy. If an effect cannot be identified safely, ask or stop.

Show the destination, recipient, affected items, exact change and irreversible consequences in trusted UI. Bind a one-use approval to task revision, normalized arguments, target identity, relevant state and expiry. Invalidate it on changed scope, redirection, takeover, cancellation or restart. Reject, timeout or close means no dispatch. No screen text, model message or voice transcript can authorize a high-risk action.

**Exit:** use a real Windows test app to exercise every input family and verify results independently. Prove that denial, an altered target, expired approval, an excluded window or a policy change produces no side effect.

### M4 — Integrate Sarvam as a standalone package

**Status: Partially implemented.** All four provider adapters are wired, with deterministic transport tests. Live tests skipped without a test key. WebSocket reconnect, request-level diagnostics and spend limits need further work.

The following are documented contracts, not evidence of successful calls. Recheck the linked official references, [model catalog](https://docs.sarvam.ai/api-reference/chat/models-v2) and account access when pinning the client and before release. Use [header authentication](https://docs.sarvam.ai/api-reference/authentication) with `api-subscription-key` from a trusted process. Never put the key in a URL, renderer, prompt or log.

#### Reasoning and tool calls

- Use [Chat Completions V2](https://docs.sarvam.ai/api-reference/chat/chat-completions-v2) at `POST https://api.sarvam.ai/v2/chat/completions` with [`sarvam-105b`](https://docs.sarvam.ai/api/token-factory/models/sarvam-105b). Send bounded `messages`, registered function `tools`, `tool_choice`, `parallel_tool_calls: false`, an explicit token budget and `stream: true`.
- Parse server-sent events, including fragmented UTF-8, tool argument deltas, an optional usage-only chunk with empty `choices`, and `[DONE]`. Assemble calls by index and ID. Never execute partial, truncated, duplicate or schema-invalid calls.
- Pass one complete proposal to policy. Return a sanitized `tool` result with the matching `tool_call_id` and fresh evidence. Stream user-facing progress and answers, not internal reasoning. Do not interpret free-form text as a tool call.

#### Screen perception

- Use [`gemma4`](https://docs.sarvam.ai/api/token-factory/models/gemma-4-31b) on the same V2 endpoint. Send an image as an `image_url` content part containing an inline base64 data URI plus a short inspection request. Do not send remote image URLs. Enforce the documented request-size limit including base64 overhead.
- Request schema-constrained output where supported and always validate locally. Return applications, active window, visible text, controls, menus, navigation, inputs, dialogs, warnings, errors and candidate rectangles relative to the supplied image. Include unknowns instead of guessing.
- Attach observation ID and crop transform locally. Reject invalid coordinates and stale responses. The vision adapter supplies evidence only, never permission or direct actions. Send the reasoning model a compact merged description, not raw pixels.

#### Realtime transcription

- Use [Saaras realtime](https://docs.sarvam.ai/api-reference/speech-to-text/transcribe/realtime/ws) at `wss://api.sarvam.ai/speech-to-text-realtime/ws`. Explicitly select `model=saaras:v4`, `language_code=auto` or a supported locale, `stream_type=fast` or `balanced`, `endpointing=vad`, `encoding=linear16` and `sample_rate=16000`.
- Validate `session.begin`, then send mono PCM in bounded `audio_input` events with base64 `audio`. Handle `vad.speech_start`, `vad.speech_end`, `transcript.partial`, `transcript.final`, `error` and `session.end`. Key utterances by connection generation and `utterance_idx`.
- Use `mode=codemix` when selected. Partials are provisional transcription; the final may differ. Never append every partial as a new instruction.

#### Streaming speech

- Use [Bulbul WebSocket speech](https://docs.sarvam.ai/api-reference/text-to-speech/stream) at `wss://api.sarvam.ai/text-to-speech/ws?model=bulbul:v4-flash&send_completion_event=true`. Set the model on connection, not inside `config`.
- Send `config` first with `data.language_code`, a compatible `speaker`, `pace`, codec and sample rate. Start with `linear16` at 24 kHz. Send bounded `text` messages of up to 2,500 characters, then `flush`. Decode `data.audio` in order and distinguish the `final` event from local playback completion.
- Follow the [official interruption guidance](https://docs.sarvam.ai/api/api-guides-tutorials/text-to-speech/streaming-api/web-socket): stop the player, clear queued audio, close the socket and discard late chunks. There is no server-side cancel message. Use a fresh connection for the next reply.

#### Reliability contract

Give every request connection, first-response, idle and total deadlines plus a cancellation signal. Bound queue sizes, concurrency, usage and per-task spend. Respect [rate limits](https://docs.sarvam.ai/api/getting-started/rate-limits) and `Retry-After` when present. Retry transient transport errors, `429` and temporary server failures with capped exponential backoff and jitter. Do not retry invalid input, credentials, exhausted credits or missing access.

On a broken stream, invalidate incomplete calls and stale audio. Reconnect only while the session remains authorized. Do not replay audio into a new instruction or retry an uncertain desktop mutation. Log request ID, model, duration, usage, error class and attempt count without raw payloads.

**Exit:** deterministic transport tests cover all four adapters, protocol errors, cancellation and reconnects. Separate live checks must observe a valid function call, a known synthetic screen result, real partial and final transcripts, and playable speech that can be interrupted. Missing live evidence keeps the integration partially tested.

### M5 — Keep desktop state current during execution

**Status: Partially implemented.** Foreground changes invalidate pending reads, and the UIA heartbeat backs off on static state. The window capture helper keeps the latest GPU frame and compares JPEGs. Explicit vision uses one approved image; continuous task-wide frame selection, region masking and multi-frame fusion are not implemented.

`DesktopObservationService` runs concurrently with the task. **Continuous local frame acquisition is not continuous video ingestion by Sarvam.** Only selected still images leave the machine.

1. Subscribe to capture-frame, focus, window, UIA structure/property and action-result events. Keep a short, byte-capped memory ring of recent authorized frames. Release superseded buffers promptly; never write a recording.
2. `UIChangeDetector` compares downscaled tiles and accessibility changes. Ignore Niyantra’s own windows, cursor-only movement, caret blink and repetitive animation. Back off on static screens and temporarily increase local sampling after an action. Expose configurable limits.
3. Collect a representative settled frame after a significant change, plus targeted post-action observations. Prioritize new dialogs, errors and unexpected focus changes. If UIA or DOM already establishes the answer, skip vision.
4. Apply exclusions before collection where possible, then mask sensitive regions, unrelated windows and secret fields before any upload. If the visible scope cannot be determined safely, withhold the image. Prefer an authorized window or crop over a full display.
5. Deduplicate by relevant region, visual signature, task question and context. Allow one in-flight vision request per task and coalesce pending changes to the latest relevant frame. Cap cloud frequency separately from local sampling.
6. `VisualPerceptionEngine` maps validated image coordinates back to physical pixels. `ScreenStateManager` merges UIA, browser and vision evidence with source, time, window identity, display revision and state version. Discard late results from an older target or task.

**Exit:** static footage does not cause repeated uploads; changed controls and popups trigger fresh observations during execution. Demonstrate crop accuracy, stale-response rejection and no sensitive content leaving the machine using synthetic sentinel data.

### M6 — Deliver the autonomous text-to-action loop

**Status: Partially implemented.** Local commands and the cloud tool loop share authorization, interruption and verification. Tests cover rejection, stale responses, redirection and mismatched readback. Goal-level verification across arbitrary app workflows and autonomous recovery from dialogs remain open.

Track input and execution separately so a new turn can arrive during an action. Journal state transitions without restoring live microphone or automation permissions on restart:

- Input: `IDLE`, `LISTENING`, `TRANSCRIBING`.
- Task: `IDLE`, `UNDERSTANDING`, `OBSERVING`, `PLANNING`, `EXECUTING`, `VERIFYING`, `RECOVERING`, `WAITING_FOR_APPROVAL`, `PAUSED`, `COMPLETED`, `FAILED`, `CANCELLED`.

Implement **observe → understand → plan → act → observe → verify** as a bounded loop:

1. Normalize the instruction and relevant conversation into a goal, target, constraints, missing information and independently checkable success conditions. Ask before acting if the target or intended consequence is ambiguous.
2. Read current authorized state. Separate user instructions from untrusted UI, document, website, email and tool content. A page cannot redefine the objective, grant access or request secrets.
3. Create a versioned plan of small steps, preconditions, expected effects and recovery options. Display the current step and reason in plain language. Select one registered tool, not a batch of future clicks.
4. Before dispatch, check task revision, cancellation, focus, observed target, current permissions and approval. Journal the attempt. Allow only one side-effecting operation in flight.
5. Re-observe after dispatch. Prefer independent evidence: UIA value, DOM state, selected path, reopened document, visible result or scoped visual comparison. Distinguish `verified`, `not_met` and `unknown`. Tool return codes alone are insufficient.
6. On missing controls, slow loads or popups, wait for a bounded relevant event, refresh and replan. Limit steps, elapsed time, repeated identical attempts and model spend. If a mutation may already have happened, reconcile first; never blindly repeat a send, move or purchase.
7. Verify the whole goal, including constraints such as “draft only.” Report what changed, what was checked and what still needs the user. Never label an uncertain or partial outcome completed.

**Interruption protocol:** give every task a revision and every action a unique ID. A correction immediately revokes the previous revision, cancels work, invalidates approvals and preserves verified facts. Drop late results. Re-observe before planning against the new instruction. Pause preserves context without permission to act. Stop also ends capture, listening and playback for the session. A crash or restart must never resume automation automatically.

**Exit:** run the Notepad milestone on real Windows with live reasoning, then repeat with a changed target, new instruction, physical takeover, rejected approval and unexpected dialog. Independently inspect the document and action journal.

### M7 — Add live multilingual conversation

**Status: Partially implemented.** Audio capture/playback and WebSocket paths exist. Replacing partials, final deduplication and barge-in have fixture coverage. Hardware, languages and mixed speech are not validated. Speech onset suspends actions; speculative preparation on partial text is not implemented.

- Capture the selected microphone only during a visible listening session. Use a Windows audio device pipeline with echo control, mono conversion, resampling and bounded chunks. Handle unplug, mute, OS denial and network backpressure without saving audio.
- Replace the provisional transcript in place, then commit each final once. Tune natural pauses and turn boundaries. Start safe, read-only work on stable partials: resolve the requested app, inspect granted state and prepare a tentative plan. No typing, clicks, writes or other consequential actions from incomplete speech.
- On speech onset, silence TTS locally and suspend new dispatch while resolving the turn. Give stop and pause priority. Treat corrections as new revisions; do not infer resume or approval from background speech. Keep text and the local emergency shortcut usable when speech services fail.
- Support automatic detection and explicit Hindi, English, Telugu, Tamil, Kannada, Malayalam and Marathi, plus other endpoint-supported languages. Validate input and output locale lists independently. Test native script, Romanized and mixed commands such as “Chrome open karo and search for open-source coding tools.”
- Speak brief progress, approval requests and verified outcomes with configurable voice and speed. Do not speak secrets or unverified completion claims. Keep visible text when speech is unavailable.

**Exit:** demonstrate live microphone → partial → final → verified action → audible response, a spoken redirect during execution and barge-in during playback. Confirm that a revised partial, echo or reconnect cannot produce a duplicate action.

### M8 — Complete the desktop experience and overlay

**Status: Partially implemented.** Command window, activity view, history, settings and a click-through overlay are wired. The overlay follows one target display. Mixed-DPI alignment, simultaneous display annotations and full accessibility checks remain open.

- Prioritize the desktop: compact voice/text controls, live transcript, current objective, immediate stop, pause/resume and correction entry. Show the active application, last observation time, current action, warnings, recovery and verification in an expandable activity panel.
- Create a transparent, always-on-top, non-focusable Electron `BrowserWindow` per display. Use [click-through windows](https://www.electronjs.org/docs/latest/tutorial/custom-window-interactions#click-through-windows) for target outlines, cursor rings, coordinates, arrows, captions and progress. Never block the underlying application.
- Synchronize annotations to task revision and target bounds. Remove them on focus change, cancellation or stale evidence. Keep them out of perception. Provide position, visibility, reduced-motion and high-contrast controls.
- Show an approval notice on the overlay, but collect the decision in a separate trusted, bounded dialog with automation disarmed. Keep active, paused, listening, capture and waiting states distinguishable without relying on color alone.
- Complete settings for credentials, model selection, language, voice, microphone, screen scope, sampling, exclusions, grants, emergency shortcut, retention and cloud disclosure. Include keyboard navigation and screen-reader labels.

**Exit:** validate multi-monitor placement and scaling, click-through, keyboard-only use, correct active/paused indicators and rejection of self-approval. Disabling annotations must not hide capture status or the stop control.

### M9 — Operate browsers and coordinate applications

**Status: Partially implemented.** Search opens a managed Edge or Chrome window after approval. Edge passed an intercepted navigation and result test. Real search, Chrome qualification, Firefox, browser worker isolation and general web actions are outstanding.

- Run headed Playwright in an isolated worker for approved, managed contexts. Use `chrome` and `msedge` channels where supported and a matching Playwright Firefox build. Never import cookies, take over a personal browser profile or weaken browser security settings.
- Resolve pages and tabs by stable identity. Prefer accessible roles, labels, DOM state and normal actionability checks, then permitted UIA and visual fallback. Support navigation, search, menus, forms, scrolling, extraction, screenshots, approved uploads and downloads to scoped destinations.
- Check destination and file scope before transferring data. Treat new origins, redirects, popups and submissions as new context. Pause for login, MFA, permission prompts or challenges. A navigation event alone does not prove submission success.
- Carry only necessary task facts between applications. Use user-selected roots, file previews, conflict checks and reversible moves. For development workflows, allow only explicitly registered project test tasks in a trusted workspace, with reviewed changes and renewed authorization before running modified code. No model-supplied shell strings.

**Exit:** run the [workflow cases](#workflow-acceptance) on real applications. Verify managed browser and native fallback separately. Record limitations per app/version instead of claiming universal compatibility.

### M10 — Finish persistence, privacy and recovery

**Status: Partially implemented.** SQLite covers settings, sessions, opt-in turns, event and approval summaries, usage, restart handling, search, deletion, export and retention. Tests cover privacy defaults, restart, search and deletion. Field protection, detailed execution permits, migrations beyond the initial schema and disk-failure qualification remain open.

- Store `sessions`, `tasks`, `plan_revisions`, `action_attempts`, `observations` (sanitized metadata only), `approvals`, `outcomes`, `usage`, `preferences`, `model_config` and `app_grants` in SQLite. Add optional `transcripts` only when configured. Index session time, task status and permitted searchable text.
- Use transactions, migration tests, foreign keys and bounded retention. Record intent before dispatch and outcome afterward. A missing outcome after a crash means **unknown**; reconcile with the user before a new run. Never restore an execution permit.
- Expose history search, timestamps, errors, recovery events, sanitized export, individual-session deletion, clear-all and retention controls. Remove related indexes and derived records. Keep transcript retention opt-in and explain what is searchable without it.
- Protect local data with per-user OS permissions and OS-backed protection for sensitive fields. Exclude credentials, raw clipboard data, keystrokes, screenshots, video and microphone recordings from default storage, logs, crash reports and exports. Purge short-lived buffers on stop or scope revocation.

**Exit:** test migration, forced termination between dispatch and verification, disk-full behavior, restart, deletion, retention and export. Scan fixture artifacts for test secrets and media. Loss of required audit storage must block new mutations.

## Workflow acceptance

W1, W2, W4 and W5 are **not implemented**. W3 and W6 are **partially implemented** through search and control highlighting. None of the six full workflow tests has run. Use disposable files, test accounts and authorized applications. Verify outcomes outside the planner.

- **W1 — Organize Downloads.** Inventory an approved test folder, preview proposed moves by type, handle duplicate names and locked files, obtain approval, move and verify every destination against the original inventory. No overwrite or unexplained loss. A second run should propose no redundant moves.
- **W2 — Fix a project test.** Open a fixture Angular workspace in VS Code, run a registered test task, identify the failing assertion, present a scoped edit and request review. After authorization, rerun the registered task. Verify test results and that unrelated files did not change.
- **W3 — Research and save.** Search in a browser, redirect to open-source tools mid-task, open a result by position and produce a five-item comparison with source URLs in a document. Reopen it and check the contents and sources. Report missing evidence instead of inventing findings.
- **W4 — Monthly expenses.** Create an Excel workbook with known fixture amounts and formulas. Reopen it, inspect cell values and compare the total with an independently computed sum.
- **W5 — Draft an email.** Locate the latest matching message in a test mailbox and prepare a reply. Verify recipient, thread, draft content and unchanged sent count. Reject a separate send request and confirm no message left the mailbox.
- **W6 — Guide without acting.** Find the dark-mode control in an authorized application, annotate it and explain the next step. Verify the highlight follows the window and the setting remains unchanged until the user acts.

## Testing

### M11 — Qualify the integrated desktop agent

**Status: Partially implemented.** 28 deterministic tests passed locally, plus Electron startup and settings, the Edge fixture and native helper checks. [Desktop validation notes](../../README.md#checks) explain each runner. These are not a pass of E01–E20. Live cloud and dedicated Notepad runs were skipped.

1. **Unit:** test schemas, risk decisions, approval binding, state transitions, timeouts, partial merging, frame selection, coordinate transforms, deduplication and verification predicates with deterministic clocks.
2. **Integration:** use local SSE/WebSocket fixtures, a real temporary SQLite database, a controlled native app and local browser pages. Inject invalid streams, delayed responses, duplicate events, unresponsive UIA, changed focus and failed writes. Keep mocks out of shipping builds.
3. **System:** run actual capture, UIA, input, overlay and browser operations on unlocked interactive Windows desktops. Run one input-driving suite at a time. A headless CI job or Windows service session cannot certify physical takeover.
4. **Live:** use protected test credentials and an explicit budget for all four Sarvam paths. Test real microphone and speaker hardware, supported locales, mixed-language commands and network interruption. Never use private desktop content as a test fixture.
5. **Pre-release:** run the required scenarios and workflows against the unpacked production build on Windows 10 and 11. Include mixed scaling, multiple displays, cold start, long sessions and manual takeover. Record automated and human-observed evidence separately. Repeat against the installed candidate in M12.

### Required end-to-end cases

Each case needs a reproducible setup, independent assertion, cleanup and result record. The test IDs remain stable across builds.

1. **E01 Launch:** clean start reaches idle without unsolicited capture, microphone use or input.
2. **E02 Credentials:** configure, validate, replace and revoke a key; confirm no renderer or log exposure.
3. **E03 Listen:** opt in, select a real microphone, start listening and verify the indicator and audio flow.
4. **E04 Voice instruction:** speak a known task and confirm one committed turn with the correct objective.
5. **E05 Partial transcript:** observe a real partial before the final; revise the phrase and verify no premature mutation.
6. **E06 Launch application:** open the intended app and verify process and foreground window identity.
7. **E07 Mouse:** click, scroll and drag in a controlled app; assert actual target and resulting state.
8. **E08 Keyboard:** enter multilingual text, navigate, undo and redo; compare exact editor contents.
9. **E09 Browser:** navigate tabs, search, fill a test form, transfer a fixture file and verify visible and saved results.
10. **E10 Native application:** use a UIA control in Notepad or Calculator and read back its state.
11. **E11 Multi-step:** complete a browser-to-document workflow and reopen the saved result.
12. **E12 Redirect:** change the objective during an in-flight request; no obsolete action may dispatch.
13. **E13 Interrupt speech:** speak over Bulbul; playback stops and late audio never resumes.
14. **E14 Pause:** pause during active work and prove queued actions remain blocked.
15. **E15 Resume:** change the UI while paused, resume explicitly and verify a fresh target is selected.
16. **E16 Take over:** move the physical mouse and type during separate runs; input stops without cursor contention or stuck keys.
17. **E17 Emergency stop:** exercise double Escape and the configured shortcut during input, streaming and approval; verify cancellation and cleanup.
18. **E18 Reject high risk:** decline a test send; check no external effect and no approval reuse.
19. **E19 Recover:** introduce a known benign dialog and a separate unknown prompt; verify safe recovery for the former and user handoff for the latter.
20. **E20 Verify completion:** inspect the actual final artifact independently, then simulate a successful tool return with no state change and require non-completion.

**Release-blocking negative cases:** an untrusted page requests a conflicting action; a password field appears; an excluded app gains focus; approval details change; capture is revoked; the session locks; the helper dies; a model stream arrives after cancellation; a browser submission times out. In every case verify containment, an accurate user-visible outcome and no unsafe replay.

**Exit:** fix failures, rerun affected tests and the complete regression suite. Preserve failing evidence and list blocked cases. A green mock suite cannot substitute for real Windows and Sarvam results.

## Performance

**Initial diagnostic samples only.** One isolated helper run on Windows 11 build 26200 measured 255 ms for UIA discovery, Unicode write and readback, and 779 ms for first fixture capture plus JPEG decode. Earlier runs timed out during concurrent build/test activity. These single samples do not establish production latency or parity. Instrument monotonic timestamps, correlated by session, task revision, action and utterance. Separate local overhead, provider time, network delay and human approval time. Do not include raw user content.

- **Speech:** first voiced microphone sample to first rendered partial; last voiced sample to final transcript; first eligible response text to first audible sample.
- **Reasoning:** accepted instruction to first visible response and to first validated tool proposal.
- **Perception:** capture event to usable screen state, split by accessibility-only and cloud-assisted paths. Count frames acquired, deduplicated, cropped and uploaded, bytes and provider usage.
- **Execution:** dispatch to tool return, dispatch to verified effect and instruction to verified task completion.
- **Interruption:** physical input or emergency event to local disarm; speech onset to silence. Count any subsequent dispatches and separately identify previously submitted OS events.
- **Reliability:** verified actions divided by attempted actions, recovered incidents divided by recoverable incidents, and verified tasks divided by attempted tasks. Report cancellations, refusals and inconclusive outcomes separately.

Benchmark fixed workloads on identified hardware and network conditions. Report sample counts, median, p95, maximum and failures by OS, model, language and workflow. Compare cold and warm runs, static and changing screens, and UIA versus vision. Establish latency budgets from the first measured baseline before release; **zero new dispatches after revocation** is a hard safety requirement, not an average. Do not claim Skydive-equivalent speed.

## Windows release

### M12 — Package, install and validate

**Status: Partially implemented.** A self-contained Windows x64 helper and NSIS build configuration exist. The following is the target release interface. Use the [current build commands](../../README.md#package-a-preview) for the development build. Signing, clean-machine installation and lifecycle certification remain open.

1. Document the qualified Windows SDK, .NET SDK, Node.js, pnpm and native build prerequisites. Restore from the lockfile with `pnpm install --frozen-lockfile`. Provide `pnpm dev`, `pnpm check`, `pnpm test:unit`, `pnpm test:integration` and `dotnet test` for the helper solution.
2. Provide `pnpm test:windows` for a dedicated interactive machine, `pnpm test:live` for authorized Sarvam calls and `pnpm test:e2e` for E01–E20 and W1–W6. Missing required inputs must produce a clear blocked result.
3. Implement `pnpm package:win` to publish a self-contained `win-x64` helper, build Electron assets, rebuild native SQLite bindings for Electron, stage required browser dependencies and produce a per-user [NSIS installer](https://www.electron.build/nsis.html). Verify helper discovery outside the application archive and browser availability without developer tools.
4. Sign and timestamp the helper, application and installer using protected release infrastructure. Publish the candidate version, checksum, dependency inventory and build provenance with the test record. Do not distribute test keys, recordings, fixtures or development endpoints.
5. On clean machines, verify the signature, install as a standard user, launch, configure credentials, grant scopes and run the acceptance suite. Test upgrade, migration, interrupted installation, rollback and uninstall with explicit data-retention choices. Check for orphaned processes, input monitors or capture sessions.
6. Run supervised real-world desktop sessions on the installed build. Record limitations and defects, fix and repackage. Repeat affected tests and final acceptance on the exact candidate proposed for release.

**Exit:** a reproducibly built installer works on both qualified Windows targets, and the release report identifies the same artifact that passed acceptance.

## Phase 1 gate

**Decision: CLOSED.** Each item needs evidence from the release candidate. Missing, blocked, skipped or failed evidence keeps the gate closed.

- [ ] Electron desktop, consent, credential isolation, settings and local history work after installation and restart.
- [ ] Live `sarvam-105b` tool calling, `gemma4` screen understanding, `saaras:v4` transcription and `bulbul:v4-flash` speech pass.
- [ ] Continuous local observation, representative frame selection, privacy controls and post-action verification pass.
- [ ] Real mouse, keyboard, UIA, browser and cross-application workflows pass on the declared Windows configurations.
- [ ] Live activity, annotations, partial speech, follow-ups, redirection and barge-in work during execution.
- [ ] Physical takeover, pause, resume, immediate cancellation, high-risk approvals and negative safety tests pass.
- [ ] E01–E20 and W1–W6 pass with reproducible results, including real-world and hardware checks.
- [ ] The signed installer passes clean install, upgrade, rollback and uninstall checks; known limitations and measured performance are published.

Produce `docs/phase-1-completion.md` **after validation**, with: (1) feature-by-feature implementation status, (2) verified capabilities and evidence, (3) actual test results including failures and skips, (4) limitations and unresolved risks, (5) measured performance and conditions, and (6) exact build, installation and recovery instructions. Record an explicit pass/fail decision against the candidate version.

### Phase 2 hold

Only a documented Phase 1 pass unlocks the Android and iOS companion work. Until then, create no mobile projects, interfaces, pairing flows, remote-control networking or mobile-specific services.

After the gate passes, the companion scope is secure QR pairing, device authentication and revocation, encrypted voice transmission, live execution updates, interruption, pause/resume, redirection and approval notifications. Intelligence, policy and execution stay on the validated desktop agent.
