# Proton Drive Bridge app

The **Proton Drive Bridge** app runs the official [Proton Drive SDK](https://github.com/ProtonDriveApps/sdk) (TypeScript, on Bun) and exposes a minimal, token-protected HTTP **file-store** API on Home Assistant's internal network. Home Assistant integrations use it to store files in your Proton Drive; the [Proton Drive Backup](https://github.com/brianveltman/home-assistant-proton-drive) integration is its first client.

See [DOCS.md](DOCS.md) for installation and configuration.

_This is a third-party application not officially supported by Proton._
