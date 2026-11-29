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

## Addresses, photos and maps

When you add or edit a restaurant or travel destination, **Look it up** finds the place and fills in its address, a map pin, the town, the website and (for restaurants) the kind of food. It also offers free photos you can tap to add. Each pick's page shows a map with Google Maps and Apple Maps buttons, and those lists get a **Map** view with every pick pinned by its rank.

These use free services that need no account, key or card:

- **OpenStreetMap** (Nominatim) finds places and addresses. It asks for no more than one lookup a second, which the server handles.
- **Wikimedia Commons** and **Wikidata** supply the photos. They're free to reuse as long as the photographer is credited, so each photo shows its credit line.
- **OpenStreetMap** map tiles and **Leaflet** draw the maps.

Famous places and travel destinations usually have plenty of photos. Small local restaurants often have few or none, so you may still want to add your own.

### Google Places (optional, better restaurant search and photos)

If the Railway variable `GOOGLE_PLACES_KEY` is set, **Look it up** uses Google first: better restaurant matches, the website, and real photos from Google Maps (each credited). If Google fails or the key is missing, the free finders above take over. The key stays on the server.

Set-up in short: make a Google Cloud project, turn on billing, enable **Places API (New)**, create an API key restricted to that API, and add it to Railway as `GOOGLE_PLACES_KEY`. Add a budget alert in Billing so any charges show up early.

## Server settings (Railway variables)

| Name | Needed? | What it does |
| --- | --- | --- |
| `DATABASE_URL` | Yes | Where the Postgres database is |
| `ALLOWED_ORIGINS` | No | Which website addresses may use the server (comma separated). Default: any |
| `JWT_SECRET` | No | Signs sign-in tokens. If unset, one is made and kept in the database |
| `GOOGLE_PLACES_KEY` | No | Turns on Google Places search and photos |
| `PGSSL` | No | Set to `true` only if your database needs SSL from outside Railway |

On its first start the server copies in the lists, votes and photo from the original claude.ai version of the site (`server/seed/seed.json`).
