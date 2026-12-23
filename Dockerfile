# allr-agent container image: thin platform overlay on top of pinned mjx-hermes-agent.
# Zero forked Hermes source files — all Allr behavior lives in isolated plugins + env shim.
ARG HERMES_BASE=mjx-hermes-agent:release
FROM ${HERMES_BASE}

ARG OPENVIKING_REPO=https://github.com/allr-ajmx/openviking.git
ARG OPENVIKING_REF=e436e3aec4247c6b9e00c54459b2bf9c70323cb2

# Install Langfuse tracing SDK + fetch pinned forked OpenViking Hermes memory plugin.
RUN uv pip install --python /opt/hermes/.venv/bin/python --no-cache-dir langfuse && \
    mkdir -p /tmp/openviking-src && \
    git -C /tmp/openviking-src init -q && \
    git -C /tmp/openviking-src remote add origin "${OPENVIKING_REPO}" && \
    git -C /tmp/openviking-src fetch --depth 1 origin "${OPENVIKING_REF}" && \
    git -C /tmp/openviking-src checkout --quiet FETCH_HEAD && \
    rm -rf /opt/hermes/plugins/memory/openviking && \
    cp -a /tmp/openviking-src/examples/hermes-plugin /opt/hermes/plugins/memory/openviking && \
    chmod -R a+rX,go-w /opt/hermes/plugins/memory/openviking && \
    rm -rf /tmp/openviking-src

# Install Allr's isolated plugins into Hermes' bundled plugin directories.
COPY --chmod=a+rX,go-w plugins/allr-prompt /opt/hermes/plugins/allr-prompt
COPY --chmod=a+rX,go-w plugins/allr-workspace-bridge /opt/hermes/plugins/allr-workspace-bridge
COPY --chmod=a+rX,go-w plugins/allr-pomerium-auth /opt/hermes/plugins/dashboard_auth/pomerium

# Compatibility CLI alias + ALLR_* -> HERMES_* environment bridge.
COPY --chmod=0755 deploy/allr-env-shim.sh /opt/allr/allr-env-shim.sh
RUN ln -sf /opt/hermes/bin/hermes /opt/hermes/bin/allr

ENTRYPOINT [ "/opt/allr/allr-env-shim.sh" ]
CMD [ ]
