#!/usr/bin/env bash
# Instala el bot en un VPS Ubuntu/Debian como servicio (sticker-bot), encendido 24/7, con la API solo local.
#
# Uso (una vez):
#   sudo git clone https://github.com/AlekingXP/sticker-sonoro-bot /opt/sticker-bot
#   sudo bash /opt/sticker-bot/deploy/instalar-vps.sh
# Para actualizar: cd /opt/sticker-bot && sudo git pull && sudo bash deploy/instalar-vps.sh
#
# Te pregunta tu número (dueño), el número del bot (para vincular con código) y el enlace de tu canal. Puedes darlos
# de antemano: sudo OWNER=52… BOT=52… CHANNEL=https://whatsapp.com/channel/… bash deploy/instalar-vps.sh
set -euo pipefail

[ "$(id -u)" = 0 ] || { echo "Córrelo con sudo."; exit 1; }
APP="$(cd "$(dirname "$0")/.." && pwd)"
DATA=/var/lib/sticker-bot
SVC=sticker-bot
ENV_FILE="$APP/.env"

echo "== Paquetes (ffmpeg, git)"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq ffmpeg git ca-certificates curl xz-utils >/dev/null

# Node 20.12 o más nuevo. Si no está, se baja Node 22 oficial de nodejs.org y se comprueba su huella SHA-256.
node_ok() {
  command -v node >/dev/null || return 1
  node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>20||(a===20&&b>=12)?0:1)'
}
if ! node_ok; then
  echo "== Node 22 (nodejs.org)"
  case "$(uname -m)" in x86_64) arch=x64 ;; aarch64|arm64) arch=arm64 ;; *) echo "Procesador no soportado: $(uname -m)"; exit 1 ;; esac
  base=https://nodejs.org/dist/latest-v22.x
  tmp="$(mktemp -d)"
  curl -fsSL "$base/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"
  file="$(grep -oE "node-v22\.[0-9]+\.[0-9]+-linux-$arch\.tar\.xz" "$tmp/SHASUMS256.txt" | head -n1)"
  [ -n "$file" ] || { echo "No encontré Node 22 para $arch"; exit 1; }
  curl -fsSL "$base/$file" -o "$tmp/$file"
  ( cd "$tmp" && grep " $file\$" SHASUMS256.txt | sha256sum -c - >/dev/null ) || { echo "La descarga de Node no coincide con su huella; no se instala."; exit 1; }
  rm -rf /opt/node22 && mkdir -p /opt/node22
  tar -xJf "$tmp/$file" -C /opt/node22 --strip-components=1
  ln -sf /opt/node22/bin/node /usr/local/bin/node
  ln -sf /opt/node22/bin/npm /usr/local/bin/npm
  ln -sf /opt/node22/bin/npx /usr/local/bin/npx
  rm -rf "$tmp"
  hash -r
fi
NODE="$(command -v node)"
echo "Node $(node -v)"

echo "== Usuario y carpetas"
id stickerbot >/dev/null 2>&1 || useradd --system --home-dir "$DATA" --shell /usr/sbin/nologin stickerbot
install -d -m 0750 -o stickerbot -g stickerbot "$DATA" "$DATA/data"
install -d -m 0700 -o stickerbot -g stickerbot "$DATA/auth"

echo "== Dependencias (versiones fijas, sin scripts de instalación)"
( cd "$APP" && HOME="$(mktemp -d)" npm ci --omit=dev --no-audit --no-fund --loglevel=error )

# ---- .env ----
set_kv() { # set_kv CLAVE valor: cambia la línea de la clave (o la agrega)
  local k="$1" v="$2"
  if grep -qE "^$k=" "$ENV_FILE"; then
    sed -i "s|^$k=.*|$k=$v|" "$ENV_FILE"
  else
    printf '%s=%s\n' "$k" "$v" >> "$ENV_FILE"
  fi
}
get_kv() { grep -E "^$1=" "$ENV_FILE" 2>/dev/null | tail -n1 | cut -d= -f2- | sed 's/[[:space:]]*#.*$//' | tr -d "\"' " || true; }
ask() { # ask "pregunta" VAR_DE_ENTORNO valor_actual
  local q="$1" given="${!2:-}" now="$3"
  if [ -n "$given" ]; then echo "$given"; return; fi
  if [ -n "$now" ] || [ ! -t 0 ]; then echo "$now"; return; fi
  local a; read -rp "$q " a < /dev/tty; echo "$a"
}

[ -f "$ENV_FILE" ] || cp "$APP/.env.example" "$ENV_FILE"
owner="$(ask "Tu número de WhatsApp (dueño), solo dígitos con lada del país:" OWNER "$(get_kv OWNER_NUMBERS)")"
bot="$(ask "El número de WhatsApp del BOT (el que se vincula), solo dígitos con lada:" BOT "$(get_kv PAIRING_NUMBER)")"
shared="$(ask "¿El bot usa el MISMO número que otro asistente tuyo? (s/n):" SHARED "$( [ "$(get_kv SHARED_NUMBER)" = true ] && echo s || true)")"
channel="$(ask "Enlace de tu canal de WhatsApp (https://whatsapp.com/channel/…), o Enter para ponerlo luego:" CHANNEL "$(get_kv CHANNEL)")"
set_kv OWNER_NUMBERS "$(echo "$owner" | tr -cd '0-9,')"
set_kv PAIRING_NUMBER "$(echo "$bot" | tr -cd '0-9')"
[ -n "$channel" ] && set_kv CHANNEL "$(echo "$channel" | tr -cd 'A-Za-z0-9:/._@-')"
if [[ "$shared" =~ ^[sSyY1] ]]; then
  # Mismo número que otro asistente: el bot no toma sus respuestas como órdenes, por privado solo tú lo usas y
  # las fotos sueltas no se vuelven sticker solas.
  set_kv SHARED_NUMBER true
  set_kv PUBLIC_MODE false
  set_kv AUTO_STICKER_PRIVATE false
fi
set_kv AUTH_DIR "$DATA/auth"
set_kv DATA_DIR "$DATA/data"
set_kv API_ENABLED true
set_kv API_HOST 127.0.0.1
set_kv API_PORT 8787
token="$(get_kv API_TOKEN)"
if [ "${#token}" -lt 32 ]; then
  token="$("$NODE" -e 'console.log(require("crypto").randomBytes(32).toString("base64url"))')"
  set_kv API_TOKEN "$token"
fi
chown root:stickerbot "$ENV_FILE"
chmod 0640 "$ENV_FILE"

echo "== Servicio"
sed "s|@NODE@|$NODE|; s|@APP@|$APP|; s|@DATA@|$DATA|" "$APP/deploy/sticker-bot.service" > /etc/systemd/system/$SVC.service
systemctl daemon-reload
systemctl enable $SVC >/dev/null
systemctl restart $SVC

cat <<EOF

Listo. El bot está encendido como servicio «$SVC».

1) Vincula el número del bot: mira el código con
     sudo journalctl -u $SVC -f
   En el teléfono del BOT: WhatsApp › Dispositivos vinculados › Vincular › «Vincular con número de teléfono»
   y escribe el código. (Ctrl+C para salir del registro.)
2) Haz al bot administrador de tu canal: en TU teléfono, abre el canal › Info del canal › Invitar
   administradores › el número del bot, y acepta la invitación en el teléfono del bot.
3) Escríbele al bot por WhatsApp: .canal  (te dice si ya puede publicar).

El token de la API está en $ENV_FILE. No lo mandes por chat.
EOF
