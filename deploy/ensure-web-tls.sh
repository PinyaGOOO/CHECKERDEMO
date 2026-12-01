#!/usr/bin/env bash
# Only prepare the public CHECKERDEMO TLS endpoint. No service/VM/firewall changes.
# Prints the validated management IPv4 to stdout; messages and fingerprint to stderr.
set -euo pipefail
umask 077
fail() { printf '[web-tls] %s\n' "$*" >&2; exit 1; }
[[ $# -le 1 && $EUID -eq 0 ]] || fail 'Использование от root: bash ensure-web-tls.sh [IPv4 ноды]'
cert=${CHECKER_TLS_CERT:-/etc/web-demo-checker/site-tls/server.crt}
key=${CHECKER_TLS_KEY:-/etc/web-demo-checker/site-tls/server.key}
ca=${CHECKER_TLS_CA:-$cert}
for file in "$cert" "$key" "$ca"; do
  [[ $file =~ ^/[a-zA-Z0-9._/-]+$ && $file != */../* && $file != */ ]] || fail "Требуется абсолютный путь без пробелов и ..: $file"
done
[[ $cert != "$key" && $ca != "$key" ]] || fail 'Пути сертификата/CA и ключа должны различаться'
command -v openssl >/dev/null && command -v ip >/dev/null || fail 'Необходимы openssl и iproute2'

mapfile -t assigned < <(ip -o -4 addr show scope global | awk '{split($4,a,"/"); print a[1]}' | sort -u)
on_node() { local a; for a in "${assigned[@]}"; do [[ $a != "$1" ]] || return 0; done; return 1; }
ip4=${1:-${CHECKER_PUBLIC_IPV4:-}}
if [[ -z $ip4 ]]; then
  # Prefer the same interface as the SSH management connection; never pick a
  # random guest/overlay bridge from hostname -I on multihomed machines.
  read -r _ _ ssh_local _ <<<"${SSH_CONNECTION:-}"
  route_src=$(ip -4 route get 192.0.2.1 2>/dev/null | awk '{for(i=1;i<NF;i++) if($i=="src"){print $(i+1);exit}}' || :)
  if on_node "$ssh_local"; then ip4=$ssh_local
  elif on_node "$route_src"; then ip4=$route_src
  elif (( ${#assigned[@]} == 1 )); then ip4=${assigned[0]}
  fi
fi
[[ $ip4 =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] && on_node "$ip4" || fail 'Не определён локальный управляющий IPv4. Укажите адрес интерфейса явно.'
host=$(hostname -s)
fqdn=$(hostname -f 2>/dev/null || printf '%s' "$host")
dns_name() { [[ ${#1} -le 253 && $1 =~ ^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)*$ ]]; }
dns_name "$host" && dns_name "$fqdn" || fail 'Некорректное DNS-имя для SAN'
identity=${CHECKER_TLS_NAME:-$ip4}
verify_as=(-verify_ip "$ip4")
if [[ $identity != "$ip4" ]]; then
  dns_name "$identity" && [[ ! $identity =~ ^[0-9.]+$ ]] || fail 'CHECKER_TLS_NAME должен содержать DNS-имя из SAN сертификата'
  verify_as=(-verify_hostname "$identity")
fi
present() { [[ -e $1 || -L $1 ]]; }
check_pair() {
  local c=$1 k=$2 anchor=$3 bits
  [[ -s $c && -f $c && -s $k && -f $k && -s $anchor && -f $anchor ]] || fail 'Сертификат, ключ или CA отсутствует/пуст'
  bits=$(stat -Lc '%a' "$k")
  [[ $(stat -Lc '%u' "$k") == 0 ]] && (( (8#$bits & 0077) == 0 )) || fail 'Закрытый ключ должен принадлежать root и быть недоступен группе/остальным'
  local from_cert from_key
  from_cert=$(openssl x509 -in "$c" -pubkey -noout) || fail 'Некорректный PEM сертификата'
  from_key=$(openssl pkey -in "$k" -passin pass: -pubout) || fail 'Нечитаемый либо зашифрованный закрытый ключ'
  [[ -n $from_cert && $from_cert == "$from_key" ]] || fail 'Сертификат и ключ не составляют пару'
  openssl x509 -in "$c" -noout -ext subjectAltName | grep -Eq 'DNS:|IP Address:' || fail 'Сертификату необходим subjectAltName'
  if [[ $anchor == "$c" ]]; then
    [[ $(openssl x509 -in "$c" -noout -issuer -nameopt RFC2253 | cut -d= -f2-) == \
       "$(openssl x509 -in "$c" -noout -subject -nameopt RFC2253 | cut -d= -f2-)" ]] ||
      fail 'Для сертификата от удостоверяющего центра укажите его CA/цепочку в CHECKER_TLS_CA'
  fi
  openssl verify -purpose sslserver "${verify_as[@]}" -check_ss_sig -CAfile "$anchor" -untrusted "$c" "$c" >&2 ||
    fail 'Сертификат не соответствует адресу, сроку действия либо CA; файлы не изменены'
}

if present "$key" || present "$cert"; then
  check_pair "$cert" "$key" "$ca"
else
  [[ $ca == "$cert" ]] || fail 'Для внешнего CA предоставьте готовую пару ключ/сертификат. Чужим CA самоподписанный сертификат не подписывается.'
  dir=$(dirname -- "$cert")
  [[ $dir != / && $dir == "$(dirname -- "$key")" ]] || fail 'Для генерации нужен отдельный общий каталог; по разным путям предоставьте готовую пару'
  if ! present "$dir"; then mkdir -p -m 0700 -- "$dir"; fi
  [[ -d $dir && ! -L $dir && $(stat -c '%u:%a' "$dir") == 0:700 ]] || fail 'Каталог для генерации должен принадлежать root и иметь права 0700'
  exec {lock}<"$dir"; flock -x "$lock"
  if present "$key" || present "$cert"; then
    check_pair "$cert" "$key" "$ca"
  else
    tmp=$(mktemp -d -- "$dir/.new.XXXXXXXX")
    trap 'rm -f -- "$tmp/server.key" "$tmp/server.crt"; rmdir -- "$tmp"' EXIT
    sans="IP:$ip4,IP:127.0.0.1,DNS:localhost,DNS:$host"
    [[ $fqdn == "$host" ]] || sans+=",DNS:$fqdn"
    [[ $identity == "$ip4" || $identity == "$host" || $identity == "$fqdn" ]] || sans+=",DNS:$identity"
    openssl req -x509 -newkey rsa:3072 -nodes -days 365 -sha256 -subj "/CN=$host" \
      -addext "subjectAltName=$sans" -addext 'basicConstraints=critical,CA:FALSE' \
      -addext 'keyUsage=critical,digitalSignature,keyEncipherment' -addext 'extendedKeyUsage=serverAuth' \
      -keyout "$tmp/server.key" -out "$tmp/server.crt" >/dev/null 2>&1 || fail 'Не удалось создать сертификат'
    check_pair "$tmp/server.crt" "$tmp/server.key" "$tmp/server.crt"
    # Hard links fail if a destination already exists. Never rotate or overwrite.
    ln -T -- "$tmp/server.key" "$key"
    ln -T -- "$tmp/server.crt" "$cert"
  fi
fi
openssl x509 -in "$cert" -noout -fingerprint -sha256 >&2
printf '%s\n' "$ip4"
