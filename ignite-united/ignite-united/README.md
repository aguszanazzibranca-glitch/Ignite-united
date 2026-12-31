# IGNITE UNITED
Run locally: `npm install && npm start`, then open http://localhost:3000

## Put it on Render
1. Upload these files to a new GitHub repository (keep the `public` folder).
2. In Render: New > Web Service, pick the repo.
3. Build command `npm install`, start command `npm start`.

## Keeping your data
Accounts and messages are saved to `data.json`. On the free plan it is **erased on every redeploy, restart or sleep**.
To keep it: use a paid instance, add a Disk mounted at `/var/data`, and set env var `DATA_DIR=/var/data`.

## Calls on strict networks
Some mobile or school networks block direct calls. Get TURN server details from a TURN provider and set env var
`ICE_SERVERS` to JSON like `[{"urls":"turn:HOST:3478","username":"U","credential":"P"}]`.

## Safety
- Message text and files are end-to-end encrypted. The server can still see usernames, group names, members, times, reactions and profile pictures.
- Set env var `INVITE_CODE` so only people you give it to can sign up.
- If you ran the first version, delete its `data.json`: old accounts do not work with this one.

## Nametags
Set env var `OWNER` to your username. Only that account can give nametags (in Settings).
