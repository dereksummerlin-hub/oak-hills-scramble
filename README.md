# Oak Hills Scramble

Live scramble scoring for Oak Hills Park (Norwalk, CT, par 71). Teams open one link, join with a cell number and
post a score per hole; everyone sees the leaderboard update live.

This repository holds only the app's code. Scores, cell numbers and the host PIN stay on the server in
`/opt/golf/data`.

## How it runs

- `server.js`: one Node 22 server with no packages to install. Scores are kept in `/opt/golf/data/scores.json`.
- `public/index.html`: the whole page.
- `deploy/setup.sh`: one-time setup on the Google Cloud server that already runs LVD Privé. It adds a separate
  service (`oak-hills-golf`, port 3100) and a separate address, and leaves the events app alone.
- `deploy/golf-fetch.sh`: every two minutes the server checks this repository and installs a new commit. If the
  new version does not start, the previous one is put back.

## First-time setup (on the server)

```
curl -fsSL https://raw.githubusercontent.com/dereksummerlin-hub/oak-hills-scramble/main/deploy/setup.sh -o /tmp/golf-setup.sh && sudo bash /tmp/golf-setup.sh
```

It prints the link to text to the teams and the host PIN. To see the PIN again:
`sudo cat /opt/golf/data/host-pin`. To use your own address later: `sudo bash /tmp/golf-setup.sh golf.example.com`.

## Updating

Push a commit to `main`. The server picks it up within two minutes. Status: `cat /opt/golf/fetch-status.txt`.

## Notes

- A cell number only links a phone to a team. No text message is sent and the number is not verified.
- Anyone on a team can post that team's scores. The host can fix any score, add or remove teams and clear the board.
- Starting a new tournament: sign in as host and use "Clear all scores", or remove the teams.
