<p align="center"><img src="assets/logo.svg" width="96" alt="Commitly logo"></p>

<h1 align="center">Commitly</h1>
<p align="center">A fast, good-looking Git client for Windows, with Claude built in.</p>

## Features

- **Changes as a folder tree**: stage or unstage single files or whole folders, discard changes, filter files
- **Diff viewer** that stays fast on huge files (large Unity scenes are loaded in chunks)
- **Commit** with summary and description, amend, `Ctrl+Enter`
- **One sync button** for fetch, pull, push and publishing a branch, plus an automatic fetch every 5 minutes
- **Branches** (local and remote) with a name/author filter, checkout, merge, rename and delete
- **History** with a commit graph; clicking a commit shows a tree of changed files and their diffs
- **Streaming search** by message, author or file/folder ("who changed *Holder Enemies* last?"); results appear while the search runs and it can be paused or stopped
- **Modular workspace**: every panel can be dragged, stacked, resized or hidden, and the layout is saved
- **Context menus**: open, show in Explorer, history, stage, discard, ignore, stash, save as patch, copy path, cherry-pick, revert, create branch or tag…
- **Claude**:
  - *Suggest* writes a short commit message
  - *Review* checks staged changes before you commit
  - shows the tokens each call uses
- **Auto-update** from a shared folder

## Requirements

- Windows 10/11
- [Git](https://git-scm.com/)
- [Node.js](https://nodejs.org/) LTS (to build or run from source)
- Optional: [Claude Code](https://claude.com/claude-code) CLI, signed in, for *Suggest* and *Review*

## Run from source

```powershell
npm install
npm start
```

## Build the installer

```powershell
npm run dist
```

This writes `dist/Commitly Setup <version>.exe`.

Note: NSIS fails on paths longer than 260 characters. If the build fails with `!include: could not open file`, build from a short folder such as `C:\src\commitly`.

## Auto-update

On start and every 30 minutes, Commitly looks for `Commitly Setup X.Y.Z.exe` in the update folder. The default folder is set in `main.js` (`DEFAULT_UPDATE_DIR`) and can be overridden with `updateDir` in `%APPDATA%\Commitly\settings.json`. If it finds a newer version, a green **Update** button appears that installs it silently and restarts the app.

To publish an update:
1. Raise `version` in `package.json`.
2. Run `npm run dist`.
3. Copy the setup file into the update folder.

## Project layout

| Path | Purpose |
|---|---|
| `main.js` | Electron main process: Git calls, search, Claude CLI, updater |
| `preload.js` | Safe bridge between the window and the main process |
| `renderer/` | User interface (HTML, CSS, JS) |
| `assets/` | Logo and app icon |
| `tools/` | Helper scripts (icon rendering, screenshots) |
