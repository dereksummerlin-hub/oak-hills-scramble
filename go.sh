#!/usr/bin/env bash
# Oak Hills Scramble: run this in Google Cloud Shell. It creates a small server of its own for the golf app
# (or reuses it if it is already there) and installs the app on it. Safe to run again.
set -uo pipefail
NAME=oak-hills-golf
ZONE=us-east1-b
[ -n "$(gcloud config get-value project 2>/dev/null)" ] || { echo "No project is selected. Run: gcloud config set project YOUR_PROJECT_ID"; exit 1; }

echo "==> Opening web traffic for the golf server"
gcloud compute firewall-rules describe golf-web >/dev/null 2>&1 || gcloud compute firewall-rules create golf-web --allow=tcp:80,tcp:443 --target-tags=golf-web --quiet || { echo "The firewall rule could not be created."; exit 1; }

echo "==> Creating the server (skipped if it already exists)"
if ! gcloud compute instances describe "$NAME" --zone="$ZONE" >/dev/null 2>&1; then
  gcloud compute instances create "$NAME" --zone="$ZONE" --machine-type=e2-micro --image-family=ubuntu-2404-lts-amd64 --image-project=ubuntu-os-cloud --tags=golf-web --quiet || { echo "The server could not be created."; exit 1; }
  echo "Waiting for it to start"; sleep 30
fi

echo "==> Installing the golf app (two or three minutes)"
CMD='sudo apt-get update -qq; sudo apt-get install -y -qq git >/dev/null; rm -rf /tmp/golf; git clone -q --depth 1 https://github.com/dereksummerlin-hub/oak-hills-scramble /tmp/golf && sudo bash /tmp/golf/deploy/setup.sh'
for try in 1 2 3 4 5 6; do
  if gcloud compute ssh "$NAME" --zone="$ZONE" --quiet --command='true' >/dev/null 2>&1; then
    gcloud compute ssh "$NAME" --zone="$ZONE" --quiet --command="$CMD"; exit $?
  fi
  echo "The server is not answering yet, trying again in 20 seconds ($try of 6)"; sleep 20
done
echo "Could not connect to the server. Wait a minute and run this again: bash g/go.sh"
exit 1
