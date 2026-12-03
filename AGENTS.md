# Discord Solo setup for agents

Run Solo from the Windows desktop with Chrome visible on screen. For a real Discord account, use `BROWSER_HEADLESS=false` and verify that the Chrome window is visible before starting an export. The dashboard and Chrome run on Windows. PostgreSQL runs in Docker Desktop.

## Check the current installation

Run commands from the repository root. Check the dashboard before starting another instance.

```powershell
Invoke-RestMethod -Uri 'http://127.0.0.1:18610/api/auth/state' -TimeoutSec 4
```

If the dashboard responds, use that instance. Check **Account** and **Export** before restarting Solo or starting a job. The database stores export checkpoints. `DATA_DIR` stores the Chrome profile and export files. Reuse both when resuming an installation.

Run `npm.cmd run start:windows` to start or resume the installation. The launcher uses the Compose service `db` in the `discord-solo` project at `127.0.0.1:18611`, with the `discord-solo_discord-solo-pgdata` volume. The Chrome profile, media, and ZIP files live in `runtime/discord-solo-preview/app-data` or the directory set by `SOLO_WINDOWS_DATA_DIR` in `.env`. Preserve the directory and volume when restarting. If a previous native PostgreSQL cluster occupies port 18611, stop that cluster before starting Solo. The command `docker compose down -v` deletes the data volume.

## Set up a new installation with PowerShell

1. Install Node.js 22.15 or later, Google Chrome, and Docker Desktop with Linux containers. Run PowerShell in the desktop session where Chrome should appear.
2. Copy `.env.example` to `.env`. Set `SOLO_DB_PASSWORD` to a long random password and keep it in the local configuration. For an existing installation, keep the password used by its PostgreSQL volume.

   ```dotenv
   SOLO_DB_PASSWORD=REPLACE_WITH_A_RANDOM_PASSWORD
   BROWSER_HEADLESS=false
   ```

   If Chrome is installed in a custom location, set `BROWSER_EXECUTABLE_PATH` to the absolute path to `chrome.exe`. Check the PowerShell environment as well. Variables already set in the process take precedence over `.env` when using `node --env-file`.

3. Install the dependencies and build the dashboard.

   ```powershell
   npm.cmd ci
   npm.cmd --prefix web ci
   npm.cmd --prefix web run build -- --configLoader native
   ```

4. Create the owner account once for a new database using the interactive prompt. The script also runs migrations. Running it again replaces the owner and closes existing dashboard sessions.

   ```powershell
   npm.cmd run start:windows -- --set-owner
   ```

5. Start Solo from the desktop terminal.

   ```powershell
   npm.cmd run start:windows
   ```

6. Open `http://127.0.0.1:18610`, sign in with the Solo owner account, and choose **Account → Connect Discord account**. If a saved account needs to authenticate again, choose **Sign in again**. The owner completes Discord sign-in in the window opened by Solo.

## Verify Chrome and stop Solo

- Once Solo starts opening Discord, verify that its Chrome window is visible on the desktop and the `[browser] launched` log reports `headless: false`. Check the connection in **Account**.
- If the dashboard is running and Chrome has yet to appear, check whether the Discord connection has started. If the log reports `headless: true`, check the `BROWSER_HEADLESS` override in the process environment and restart from the desktop session with `false`. Compose runs Chrome through Xvfb. Use the native setup above to see Chrome on the Windows desktop.
- For a foreground process, press `Ctrl+C` and wait for `shutdown complete` in the log. Use **Cancel** in **Export** when asked to stop a job. **Resume** uses the saved checkpoint.
- Use simulated Discord for automated tests. Export from a real account only within the scope requested by the user.
