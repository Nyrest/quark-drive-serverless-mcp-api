# Quark Drive MCP

Connect your Quark Drive to an AI assistant so you can find files, ask questions about documents and review changes before organizing folders. Your private dashboard shows connection health, transfers and which apps can use your drive.

This is an **unofficial project with no affiliation to Quark**. The bundled app identifier comes from Quark’s public Skill package. A nightly check for updates is on by default and can be turned off in **Settings > Advanced**. Live Cloudflare deployment and real Quark accounts or transfers haven’t been verified.

## Create your own service

**Be ready to create your account immediately after deployment. The first visitor to complete setup becomes the only owner.** Keep the address private until you finish. If a new site already asks you to sign in and you didn’t set it up, take it offline and investigate before connecting Quark.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Nyrest/quark-drive-serverless-mcp-api)

Sign in to Cloudflare and connect GitHub so Cloudflare can create your copy. Choose a unique Worker name and a workers.dev address if prompted. Keep the proposed database, build and deploy settings. For the only required secret, `BETTER_AUTH_SECRET`, use a password manager to generate and save a long random value, such as 64 random letters and digits. Use a separate password for your dashboard. Changing the secret can make saved credentials unreadable.

The [Cloudflare setup flow](https://developers.cloudflare.com/workers/platform/deploy-buttons/) should provision the database and Durable Objects. The deploy script runs database migrations automatically.

## Four steps after deployment

1. **Claim the dashboard.** Open the production HTTPS address ending in workers.dev. Create your account with your email and a unique password. Sign in and add a passkey in **Settings > Security**.
2. **Connect Quark Drive.** Open the authorization page or scan the QR code with Quark. Check the account, approve access and return to the dashboard. Wait for the **Connected** status.
3. **Link an assistant.** Open **AI apps**, choose your app and follow its guide. Use the displayed address ending in `/mcp`. Review the requested permissions and start with read access.
4. **Check the connection.** Ask “Is my drive connected? Find a document named Travel without changing anything.” For a transfer, try a small file with the Python tool below and check its progress in **Transfers**.

## Choose permissions

Every permission allows a connection check. Give each app only what it needs. Disconnect unused apps in **AI apps** and revoke unused tokens in **Settings > Advanced**.

| Permission | What the app can do |
| --- | --- |
| `drive.read` | View account details, browse and search files, read text and review plans. |
| `drive.write` | Create folders, move or rename files, apply organization plans and undo supported changes. |
| `share` | Create links, inspect shared files, save copies and check for updates. A public link can expose files to anyone who receives it. |
| `transfer` | Upload and download files, manage transfers and remove task records. Removing a record leaves cloud files intact. |
| `transfer.direct` | Get Quark account headers for direct downloads. Add this only to a personal token on a trusted computer. Without it, downloads go through your Worker. |
| `ai` | Request summaries and answers and organize photos or videos. These actions may use Quark quotas. |
| `account.manage` | Revoke the Quark connection after confirmation. Cloud files stay in place. |

Review the destination, file list and copy or move choice before agreeing. Only some operations can be undone. AI apps can see the information returned to them.

## Use Python for many files

Download `/skill/quark-drive.zip` from your service. Unzip it and open a terminal in the `quark-drive` folder. Use Python 3.10 or newer. In **Settings > Advanced**, go to **Access tokens**, create an expiring personal token with `transfer`, and save it when shown. Use a secret manager to supply `QUARK_DRIVE_URL` (your HTTPS address without `/mcp`) and `QUARK_DRIVE_TOKEN` to that process, or follow the [private configuration file instructions](skills/quark-drive/references/setup.md). Keep credentials out of chat, commands and links.

```sh
python scripts/quark_drive.py status
python scripts/quark_drive.py upload notes.txt --parent-fid FOLDER_ID --policy skip
python scripts/quark_drive.py download FILE_ID --output downloads
python scripts/quark_drive.py resume JOB_ID
```

Replace the IDs with those from your file search or transfer report. Use the same token, computer and unchanged source file to resume. Keep the private state folder outside any directory you upload. See [transfer examples](skills/quark-drive/references/transfers.md).

## Updates and costs

Review changes in the [source repository](https://github.com/Nyrest/quark-drive-serverless-mcp-api), merge them into your connected copy and check the Cloudflare build. Keep your existing database binding and ID, Worker address and secret. The nightly identifier check doesn’t install software updates.

Cloudflare can charge for requests, computation, database use and Durable Objects. Check [usage and pricing](https://developers.cloudflare.com/workers/platform/pricing/) and [plan limits](https://developers.cloudflare.com/workers/platform/limits/). A local dry run measured about 6 MiB of Worker code. Local startup profiling took under one second. These measurements don’t predict production costs or guarantee that password setup or large transfers fit a free plan. Proxy uploads are subject to request size limits. Quark storage and membership restrictions still apply.

## Troubleshooting

- **Deployment failed.** Check the build log for the secret prompt, database provisioning and migration step. Confirm the deploy command runs `npm run deploy` after `npm run build`.
- **Access expired.** Select **Reconnect** and approve the same Quark account. If app signatures fail, turn on updates and check again in **Settings > Advanced**.
- **An assistant can’t connect.** Copy the production `/mcp` address again, disconnect the old connection, then reconnect and check permissions.
- **A transfer stopped.** Check the task and available space before resuming. If a write timed out, check its status before trying again to avoid duplicates.

## Developers

Use Node 26, npm 11 and Python 3.10+. Run `npm ci`, copy `.dev.vars.example` to `.dev.vars` and set a fresh local secret. Run `npx wrangler d1 migrations apply DB --local`, then `npm run dev`. Use `npm run check`, `npm test` (includes a production build), `npm run test:reference` with Playwright Chromium, `npm run verify:publish` and `npx wrangler deploy --dry-run`. Set `PYTHON` or `CHROMIUM_PATH` if needed.

Open `/reference` for interactive examples and `/openapi.json` for schemas. Test requests use personal Bearer tokens and can change real files. Start with `GET /api/v1/account/status` and reload to clear the token. REST accepts personal tokens only. Streamable HTTP at `/mcp` also accepts OAuth. Reuse an Idempotency-Key only for an identical retry. For `confirmation_required`, show the preview and wait for approval before resubmitting with its confirmationId.
