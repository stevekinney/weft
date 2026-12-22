---
"@lostgradient/weft": minor
---

Allow a mailbox consumer to decline a FIFO head with `MailboxClaimOptions.acceptHead`. The command keeps its position and attempt count so the intended consumer can claim it.

Use `@lostgradient/weft/bun` or `@lostgradient/weft/node` for the server host and worker factory. The client and testing entry points are available separately. Install `@a2a-js/sdk` when using the A2A entry point. The SQLite and IndexedDB storage entry points include their runtime sources.
