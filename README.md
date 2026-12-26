# Beru

Editor de video por lotes con overlays de texto desde Excel, desenfoque, recorte y eliminación de logotipos.

## Requisitos

Beru admite exclusivamente Windows. El desarrollo, las pruebas y la compilación también requieren Windows.

| Componente       | Desarrollo (`npm run dev`) | Instalador `.exe`             |
| ---------------- | -------------------------- | ----------------------------- |
| Node.js 22.12+   | Sí                         | No (incluido en el build)     |
| Python 3.14.8    | Sí (solo para desarrollo)  | **No** — incluido empaquetado |
| FFmpeg / ffprobe | Auto con `npm install`     | Incluidos en el instalador    |

El instalador de Windows incluye **FFmpeg, ffprobe y el procesador de video** (`beru-processor.exe`). No hace falta instalar Python ni FFmpeg manualmente.

Para ejecutar `processor.py` directamente, instala las dependencias con `python -m pip install -r python/requirements.txt` en el entorno de desarrollo. El comando `npm run build:processor` prepara su propio entorno y empaqueta el procesador con el modelo incluido.

Los videos de entrada deben estar **disponibles localmente** en disco. Archivos de OneDrive, Google Drive o Dropbox en modo "solo en la nube" no se pueden procesar hasta que se descarguen.

## Instalación

```bash
npm install
```

`npm install` descarga automáticamente FFmpeg y ffprobe en `bin/` (script `postinstall`).

Si los binarios no se copiaron, ejecute manualmente:

```bash
npm run fetch:ffmpeg
```

## Uso

```bash
npm run dev
```

### Quitar logo con IA local

En **Quitar logo → Métodos avanzados → IA local**, selecciona el logo completo, incluyendo su sombra. Mantén el rectángulo ajustado para conservar el fondo visible. La vista rápida es una aproximación. Revisa la vista exacta antes de exportar y prueba primero con un intervalo corto. La inferencia en CPU puede tardar varios segundos por fotograma.

Beru sigue puntos del fondo en los fotogramas anterior y siguiente mediante flujo óptico Lucas-Kanade piramidal. Comprueba el desplazamiento en ambas direcciones y descarta coincidencias inconsistentes. [MI-GAN](https://github.com/Picsart-AI-Research/MI-GAN) completa las partes que siguen ocultas. Esos detalles son estimaciones y pueden variar entre fotogramas. El recorte con su contexto debe caber en 921 600 píxeles y debe quedar fondo visible.

El procesamiento se ejecuta sin conexión. El [modelo ONNX de MI-GAN](https://huggingface.co/andraniksargsyan/migan/blob/406830d0fa60666da0071c342ad2fbc8f30c5c64/migan.onnx) y su [licencia MIT](resources/models/MI-GAN-LICENSE.txt) se distribuyen con el procesador. La sesión se carga al usar este método y se comparte entre los trabajos de un mismo proceso.

## Pruebas

```bash
npm test
```

## Compilación

```bash
npm run build
```

El instalador se genera en `dist-installer/`.

## Firma de código (Windows)

Para firmar el instalador en GitHub Actions, configura los siguientes secrets:

- `WINDOWS_CERTIFICATE_BASE64`: Certificado `.p12`/`.pfx` en Base64
- `WINDOWS_CERTIFICATE_PASSWORD`: Contraseña del certificado

## Licencia

Este proyecto está bajo licencia MIT.
