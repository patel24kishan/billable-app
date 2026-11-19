# Google Cloud setup for Drive sync

Billable syncs through a hidden app folder in **your own** Google Drive. To do that it needs a Google Cloud project with OAuth client IDs. You create these once, in your own Google account. Nothing here costs money.

You only need a browser. Keep the IDs you create; you'll paste them into Billable's config at the end. None of them are secret passwords, but don't post them publicly.

## 1. Create the project
1. Open https://console.cloud.google.com/ and sign in with the Google account whose Drive should hold your data.
2. Click the project picker at the top, then **New project**. Name it `Billable`, then **Create**, and select it.

## 2. Enable the Google Drive API
1. Go to **APIs & Services → Library**.
2. Search for **Google Drive API**, open it and click **Enable**.

## 3. Configure the consent screen (Google Auth Platform)
1. Go to **APIs & Services → OAuth consent screen**. Newer consoles call this **Google Auth Platform → Branding / Audience / Data access**.
2. **App name:** `Billable`. **User support email:** your address. **Audience:** *External*. **Developer contact:** your address. Save.
3. **Data access / Scopes:** add exactly these three:
   - `.../auth/drive.appdata` (see, create and delete its own configuration data in your Google Drive)
   - `openid`
   - `.../auth/userinfo.email`

   All three are *non-sensitive*, so Google's full security review is not needed.
4. **Audience / Test users:** add your own Google address.

### Testing vs production
While the app's publishing status is **Testing**, Google expires sign-ins after **7 days**, and you would have to sign in again weekly. Once the spike in step 1 works, click **Publish app**. With only non-sensitive scopes this needs, at most, basic verification. Until it's verified, users see an "unverified app" notice they can click through.

## 4. Create the OAuth client IDs
Go to **APIs & Services → Credentials → Create credentials → OAuth client ID**.

| Client | Application type | Settings | What to copy |
|---|---|---|---|
| Desktop app | **Desktop app** | Name: `Billable Desktop` | Client ID, and the client secret (not confidential for desktop apps, but still needed by Google's token endpoint) |
| Web app (browser version) | **Web application** | Name: `Billable Web`. **Authorized JavaScript origins:** `http://localhost:5173` (dev), plus your real site later. No redirect URIs needed. | Client ID |
| Android (later) | **Android** | Package name and SHA-1 of the signing key | Client ID |
| iOS (later) | **iOS** | Bundle ID | Client ID |

Create only **Desktop** and **Web** now. Android and iOS come with the phone apps.

## 5. Give Billable the IDs
Create `W:\AI Projects\billable-app-extract\billable-web\sync.config.local.json` (it is git-ignored, so it never reaches GitHub):

```json
{
  "desktopClientId": "xxxxxxxx.apps.googleusercontent.com",
  "desktopClientSecret": "GOCSPX-xxxxxxxx",
  "webClientId": "yyyyyyyy.apps.googleusercontent.com"
}
```

Then tell Claude it's in place. The step-1 spike checks that the desktop and web clients see the same hidden folder, then measures how fast a change travels.

## Removing access later
You can revoke Billable's access any time at https://myaccount.google.com/permissions. The hidden app folder and its data stay in your Drive until you delete them. To delete them, go to **Drive → Settings → Manage apps → Billable → Delete hidden app data**.

## Web build config
The web build reads its OAuth client id from Vite env. Create `.env.local` in the billable-web folder (git-ignored):

```
VITE_GOOGLE_WEB_CLIENT_ID=yyyyyyyy.apps.googleusercontent.com
```

Restart `npm run dev` or rebuild afterwards. Without it, Google sync shows as "not configured" and the app works locally only, as before.
