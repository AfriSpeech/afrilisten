"""
Modal deployment for the AfriListen token service.

This runs the exact Node service `npm start` runs locally: `server.mjs`
adapting the fetch handler in `src/index.mjs` to Node's http server. Nothing
here is Modal-specific about the service itself; Modal just holds the
container's port open and proxies requests to it.

The service translates page text, converts it to IPA, asks an Africa TTS
audio.cpp server for WAV audio, and records per-language feedback. The browser
sends the extracted page text to this container and receives a finished clip;
it never talks to audio.cpp or holds a speech provider key.

Feedback is one small file per rating on a Modal Volume, not one shared,
appended-to file: Volumes commit in the background and use last-write-wins on
a shared file, so two ratings written around the same moment from different
containers could silently drop one. Two different files never conflict. See
src/lib/feedback.mjs for the full reasoning.

Deploy:  modal deploy modal_app.py
Logs:    modal app logs afrilisten
"""
import os
import subprocess

import modal

# The secret and volume below keep their original internal names on purpose:
# renaming them would create fresh, empty resources rather than carry over
# the existing key and feedback data, whereas the app name only decides the
# URL slug and is safe to change freely.
app = modal.App("afrilisten")

PORT = 8787
FEEDBACK_DIR = "/data/feedback"

# create_if_missing so the very first deploy doesn't need a separate manual
# step; the volume then persists across every redeploy after that.
feedback_volume = modal.Volume.from_name("afrispeech-listen-feedback", create_if_missing=True)

image = (
    modal.Image.debian_slim(python_version="3.12")
    .apt_install("curl", "ca-certificates", "gnupg")
    # Debian's own nodejs package is far behind; the service needs Node >=20.
    .run_commands(
        "curl -fsSL https://deb.nodesource.com/setup_22.x | bash -",
        "apt-get install -y nodejs",
    )
    .workdir("/app")
    # Copied and installed before the rest of the source, so this layer is
    # cached and only rebuilds when the dependencies actually change.
    .add_local_file("package.json", "/app/package.json", copy=True)
    .add_local_file("package-lock.json", "/app/package-lock.json", copy=True)
    .run_commands("cd /app && npm ci --omit=dev")
    .add_local_dir(
        ".",
        "/app",
        copy=True,
        ignore=[
            "node_modules", ".git", "test", ".env", ".env.example",
            "*.md", "modal_app.py",
            # The widget and its Readability dependency: served to embedders
            # from this repo via jsDelivr, not by this server, which has no
            # route for static files at all.
            "public",
        ],
    )
)


@app.function(
    image=image,
    secrets=[modal.Secret.from_name("afrispeech-listen-secrets")],
    # This deployment is the zero-config default every embedder's widget talks
    # to unless they set up their own, so the shared daily budget below bounds
    # how much Africa TTS work it will accept. LISTEN_SHARED_DEFAULT flips the
    # usage notice's wording to say so.
    env={"LISTEN_BUDGET_PER_DAY": "10000", "LISTEN_SHARED_DEFAULT": "1"},
    volumes={"/data": feedback_volume},
    timeout=1800,
    # One container kept running at all times, so a reader never pays for a
    # cold start. Raise this only if traffic needs more than one warm container
    # at once; extra containers beyond this floor scale down via
    # scaledown_window.
    min_containers=1,
    # The Node service mostly waits on translation and audio.cpp, so CPU use
    # is light even while synthesis requests are in flight.
    cpu=0.125,
    memory=256,

    # How long an extra container (beyond the one min_containers keeps warm)
    # stays up after a burst of traffic before scaling back down.
    scaledown_window=60,
)
# High on purpose: the rate limiter and the shared daily budget are in-memory
# per container (see src/lib/ratelimit.mjs), not a distributed counter, so
# they are only accurate as long as one container is handling everything.
# Synthesis requests are I/O-bound, so one container can hold many in flight;
# raising this keeps traffic on one accurate counter instead of spreading it
# across containers that each enforce the limits independently.
@modal.concurrent(max_inputs=100)
@modal.web_server(PORT, startup_timeout=60)
def serve():
    subprocess.Popen(
        ["node", "server.mjs"],
        cwd="/app",
        env={**os.environ, "PORT": str(PORT), "HOST": "0.0.0.0", "LISTEN_FEEDBACK_DIR": FEEDBACK_DIR},
    )
