# Turkey Bowl Invitational (Oak Hills Scramble)

Live scramble scoring for Oak Hills Park (Norwalk, CT, par 71). Teams open one link, join with a cell number and
post a score per hole; everyone sees the leaderboard update live.

This repository holds only the app's code. Scores, cell numbers and the host PIN stay on the server in
`/opt/golf/data`.

## How it runs

- `server.js`: one Node 22 server with no packages to install. Scores are kept in `/opt/golf/data/scores.json`.
- `public/index.html`: the whole page.
- `deploy/setup.sh`: one-time setup on an Ubuntu server on Google Cloud. On a fresh server it installs Node.js and
  Caddy; beside another app it only adds its own service (`oak-hills-golf`, port 3100) and address.
- `deploy/golf-fetch.sh`: every two minutes the server checks this repository and installs a new commit. If the
  new version does not start, the previous one is put back.

## First-time setup (on the server)

```
sudo apt-get update -qq && sudo apt-get install -y -qq git && rm -rf /tmp/golf && git clone --depth 1 https://github.com/dereksummerlin-hub/oak-hills-scramble /tmp/golf && sudo bash /tmp/golf/deploy/setup.sh
```

It prints the link to text to the teams and the host PIN. To see the PIN again:
`sudo cat /opt/golf/data/host-pin`. To use your own address later: `sudo bash /tmp/golf/deploy/setup.sh golf.example.com`.

## Updating

Push a commit to `main`. The server picks it up within two minutes. Status: `cat /opt/golf/fetch-status.txt`.

## Notes

- A cell number only links a phone to a team. No text message is sent and the number is not verified.
- Anyone on a team can post that team's scores. The host can fix any score, add or remove teams and clear the board.
- Starting a new tournament: sign in as host and use "Clear all scores", or remove the teams.

## Lock-screen notifications

Phones can turn on notifications from the Join tab (iPhones first add the app to the Home Screen). The server sends
them itself with the standard Web Push protocol, no packages: `public/sw.js` shows them, and the server keeps its
signing keys in `data/vapid.json` and each board's sign-ups in `data/push-main.json` and `data/push-demo.json`.
Deleting `vapid.json` makes every phone sign up again. Everyone gets heating-up and choking alerts; chirps and
comments go only to the team they are for, and Fireball orders to the cart's phone.

## Host sign-in

The host signs in on the Join tab with their own cell number, like every player. The number is set in the Host tab
and kept in `data/host.json`, never in this repository. The first time it is used on a device the host confirms it is
them with the host PIN. The device is then remembered. The host PIN and the private host link keep working as a way in.

## Payments

The app never moves money itself. It shows buttons that open Venmo with the amount filled in, and, when the host has
pasted a checkout link in the Host tab (a Stripe payment link, for example), a button that opens that page so people
can pay by Apple Pay or card. Stripe links are tagged with the team's name so the host can match payments to teams.
The host still marks teams paid by hand.
