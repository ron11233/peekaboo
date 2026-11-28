#!/bin/sh
# Starts the API for local development.
#
# Compose watch copies host files into this container, and Compose reuses the container while
# its image is unchanged, so those copies can outlive the files on the host. The migrate
# service writes a new id each time the stack is started. When the id changes, src/ goes back
# to what the image was just built from.
reset_source() {
  if [ -f /session/id ] && ! cmp -s /session/id .session; then
    # Left alone when nothing differs, so that the API is not restarted for nothing.
    if ! diff -rq src.image src >/dev/null 2>&1; then
      find src -mindepth 1 -delete && cp -a src.image/. src/ || return 1
    fi
    cp /session/id .session
  fi
}

reset_source || exit 1
# This container may still be running when the stack is started again.
while sleep 1; do reset_source; done &
exec npm run start:dev
