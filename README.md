# mail.com IMAP/SMTP bridge

An unofficial, self-hosted bridge for using a mail.com account with Apple Mail or another IMAP client. It reads mail through mail.com's mobile API and sends through the same API. One bridge can serve several accounts on the same IMAP and SMTP ports.

## Install

Install Docker Engine and the Docker Compose plugin, then run on Ubuntu, macOS, or another Docker host:

```sh
git clone https://github.com/Delitants/mailcom-bridge.git
cd mailcom-bridge
./scripts/install.sh
```

The installer asks where to bind the ports, creates a TLS certificate, and prompts for your mail.com address. It also asks how many days of mail to show; the default is **365**. Keep the bridge password printed at the end for your mail client.

Choose **browser sign-in** (the default) for free accounts, including accounts without two-factor authentication. Open the printed mail.com URL on any device and sign in there. When the browser redirects to `lpebgcnlaohcgdfhbffjajlnpifdkllg.chromiumapp.org`, copy the **entire address-bar URL**, even if the page says it cannot load, and paste it into the installer's hidden prompt within 15 minutes. That address carries a one-time code; keep it private. The installer exchanges it on the bridge host, checks the mailbox address, and stores a refreshable MailCheck OAuth session. Your mail.com password stays in your browser.

The alternative **password and two-factor code** method uses mobile OAuth. Your mail.com password and code are used only during setup. Some accounts cannot complete that route; use browser sign-in if it redirects to a support page.

The default bind address is `127.0.0.1`. Choose the host's LAN IP during installation if another device needs to connect. If you use a custom hostname or IP, enter it as the certificate host so the certificate matches the address used by your mail client.

## Mail client settings

| | Incoming mail | Outgoing mail |
| --- | --- | --- |
| Server | Certificate host or LAN IP | Same |
| Port | `1993` | `1587` |
| Security | SSL/TLS | SSL/TLS (implicit TLS) |
| Authentication | Password | Password |
| Username | Full mail.com address | Same |
| Password | Bridge password from setup | Same |

The installer prints the self-signed certificate's SHA-256 fingerprint. Check it before trusting the certificate in your mail client. You can also use your own certificate and key by replacing `data/tls/cert.pem` and `data/tls/key.pem`, keeping them owner-only, then restarting the bridge.

If mail.com redirects sign-in to a support or verification page, setup reports that page's HTTP status, path, and title. The bridge cannot complete that account check automatically. The report omits the page body, URL query, password, and OAuth tokens.

## Accounts and message age

```sh
./scripts/manage.sh add                    # add another mail.com account
./scripts/manage.sh list                   # show configured accounts and age limit
./scripts/manage.sh days 90                # show only the last 90 days
./scripts/manage.sh days 0                 # show all mail
./scripts/manage.sh reset-password you@mail.com
```

All accounts use the same server ports. Each has its own full-address username, bridge password, OAuth session, and UID index. The age limit applies to all folders and uses mail.com's received date. Older mail stays on mail.com; it is simply hidden from the IMAP view. Changing the limit does not delete mail.

## What the bridge stores

The bridge fetches message headers and bodies on demand and **does not store message copies on disk**. To handle Apple's chunked reads, it can hold up to 32 MiB of message data per IMAP connection in memory for at most two minutes. The owner-only `data/` directory holds refreshable OAuth sessions, numeric IMAP UID metadata, the TLS key, and salted hashes of bridge passwords. Back it up privately. Mail clients may keep their own local caches.

An update that changes message formatting may make your mail client download the visible messages again once. This refreshes the client's cached copies; it does not change mail on mail.com.

The bridge passes message moves and deletions to mail.com. Moving a message to another folder, including Trash, updates the mail.com mailbox. IMAP `\Deleted` marks a message for deletion; `EXPUNGE` or `CLOSE` moves it to Trash, or permanently deletes it when it is already in Trash. Read/unread flags and sending also update mail.com.

When you send through the bridge, mail.com creates the Sent copy. The bridge confirms a mail client's `APPEND` to Sent against that existing copy, so saving Sent does not send a second message. Apple Mail drafts are saved to mail.com. IMAP `APPEND` to other folders is not supported.

Apple Mail on macOS may send `COPY` when you press Delete or Move, even though the bridge offers `MOVE`. During installation, you can opt in to **treat `COPY` as `MOVE`** so those actions reach mail.com. With this setting, a real **Copy To** action also moves the original message instead of duplicating it. It applies to every client using the bridge. To change it later, set `BRIDGE_COPY_AS_MOVE=1` or `0` in `.env` and run `docker compose up -d --no-build`.

IMAP IDLE checks for new mail every 15 seconds; mail.com does not provide this bridge with instant upstream push. The mobile API and login pages can change, so reauthentication or a bridge update may occasionally be needed. This project is not affiliated with mail.com.
