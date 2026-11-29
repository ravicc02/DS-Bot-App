FROM docker.io/trycua/xfce-cua@sha256:274eb636f5cf3fc58f705916ee72b7a701270b3877369d08533a385c5325be9b AS certificates

FROM scratch
ADD ubuntu-base.tar.gz /
COPY --from=certificates /etc/ssl/certs/ca-certificates.crt /tmp/build-ca.crt
RUN set -eu; \
    sed -i 's|http://|https://|g' /etc/apt/sources.list.d/ubuntu.sources; \
    printf '#!/bin/sh\nexit 101\n' > /usr/sbin/policy-rc.d; \
    chmod 0755 /usr/sbin/policy-rc.d; \
    export DEBIAN_FRONTEND=noninteractive; \
    apt-get -o Acquire::https::CaInfo=/tmp/build-ca.crt -o Acquire::Retries=2 -o Acquire::https::Timeout=30 update; \
    apt-get -o Acquire::https::CaInfo=/tmp/build-ca.crt -o Acquire::Retries=2 -o Acquire::https::Timeout=30 install -y --no-install-recommends docker.io iptables nftables iproute2 socat ca-certificates; \
    apt-get clean; \
    rm -f /tmp/build-ca.crt; \
    rm -rf /var/lib/apt/lists/*; \
    test -x /usr/bin/sleep; \
    command -v chroot nft nsenter ip socat dockerd >/dev/null; \
    docker --version >/dev/null; \
    printf '[automount]\nenabled=false\nmountFsTab=false\n\n[interop]\nenabled=false\nappendWindowsPath=false\n\n[boot]\nsystemd=false\n\n[user]\ndefault=root\n' > /etc/wsl.conf; \
    printf '%s\n' '{"bip":"10.230.0.1/24","default-address-pools":[{"base":"10.231.0.0/16","size":24}],"log-driver":"local","log-opts":{"max-size":"20m","max-file":"3"}}' > /etc/docker/daemon.json; \
    printf 'cua-runtime setup 3\n' > /etc/cua-runtime
CMD ["/bin/sh"]
