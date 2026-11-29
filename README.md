# Horanimals 25

The family "top 25" lists site, with a private sign-in for each family member.

There are two parts:

| Folder | What it is | Where it runs |
| --- | --- | --- |
| `web/` | The website people see | Vercel |
| `server/` | The database and sign-ins | Railway (with a Postgres database) |

The website asks the server for the lists, votes and photos. Nobody can see anything without signing in.

## Going live, step by step

### 1. Railway (the server and database)

1. Go to [railway.com](https://railway.com) and sign up with your GitHub account.
2. Click **New Project**, then **Deploy from GitHub repo**, and pick **horanimals-25**. If it isn't listed, click **Configure GitHub App** and give Railway access to that repo.
3. Click the new service, open **Settings**, and set **Root Directory** to `server`.
4. Back on the project canvas, click **+ Create** (or right-click the canvas), choose **Database**, then **PostgreSQL**.
5. Click your server service again, open **Variables**, click **New Variable**, name it `DATABASE_URL`, and set its value to `${{Postgres.DATABASE_URL}}` (Railway will offer it as a reference). Click **Deploy** if it asks.
6. In the server's **Settings**, under **Networking**, click **Generate Domain**. Copy the address it gives you (it ends in `.up.railway.app`).
7. Open that address in your browser. It should say "Horanimals 25 server is running."

### 2. Point the website at the server

Put the Railway address in `web/config.js`, between the quotes, with no slash at the end. (Claude can do this for you.)

### 3. Vercel (the website)

1. Go to [vercel.com](https://vercel.com) and sign up with your GitHub account.
2. Click **Add New**, then **Project**, and import **horanimals-25**.
3. Set **Root Directory** to `web`. Leave **Framework Preset** as **Other**. Click **Deploy**.
4. Vercel gives you an address ending in `.vercel.app`. That's your live site.

### 4. Make your account (do this right away)

Open the Vercel address. The first visit shows **Set up Horanimals 25**. Make your account there. Use the name **Jim** so your existing points stay yours.

The first account is the admin. Click **Signed in as Jim**, then **Family accounts**, to add Tracy, Jack and Henry. Give each of them their username and starting password; they can change the password themselves.

### 5. Optional: lock the server to your site

In Railway, add a variable `ALLOWED_ORIGINS` set to your Vercel address (for example `https://horanimals-25.vercel.app`). The server will then only answer your own site.

## Updating the site later

Any change pushed to the `main` branch on GitHub goes live by itself: Vercel rebuilds the website and Railway rebuilds the server.

## Server settings (Railway variables)

| Name | Needed? | What it does |
| --- | --- | --- |
| `DATABASE_URL` | Yes | Where the Postgres database is |
| `ALLOWED_ORIGINS` | No | Which website addresses may use the server (comma separated). Default: any |
| `JWT_SECRET` | No | Signs sign-in tokens. If unset, one is made and kept in the database |
| `PGSSL` | No | Set to `true` only if your database needs SSL from outside Railway |

On its first start the server copies in the lists, votes and photo from the original claude.ai version of the site (`server/seed/seed.json`).
