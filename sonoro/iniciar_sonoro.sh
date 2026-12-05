cat << 'EOF' > ~/sonoro/iniciar_sonoro.sh
#!/data/data/com.termux/files/usr/bin/bash

PROJECT_DIR="$HOME/sonoro"
cd "$PROJECT_DIR" || { echo "[ERROR] No se encontró $PROJECT_DIR"; exit 1; }

echo "Directorio actual: $(pwd)"
echo ""

# 1. Verificar e instalar dependencias del sistema si faltan
if ! command -v node >/dev/null 2>&1 || ! command -v ffmpeg >/dev/null 2>&1; then
    echo "[INFO] Instalando Node.js y ffmpeg..."
    pkg update -y && pkg install nodejs-lts ffmpeg -y
fi

echo "[OK] Node.js: $(node -v)"
echo "[OK] ffmpeg listo"
echo ""

# 2. Instalar dependencias de Node.js
if [ ! -f "package.json" ]; then
    echo "[ERROR] No se encontró package.json en $PROJECT_DIR"
    exit 1
fi

echo "[INFO] Verificando/instalando paquetes npm..."
npm install || { echo "[ERROR] Falló npm install"; exit 1; }

# 3. Mantener despierto el teléfono mientras corre el bot
termux-wake-lock 2>/dev/null

echo ""
echo "[INFO] Lanzando sticker-audio-bot..."
npm start
EOF

chmod +x ~/sonoro/iniciar_sonoro.sh
./iniciar_sonoro.sh