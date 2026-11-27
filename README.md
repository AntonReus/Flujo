# Orquestador de Flujos Empresariales con Agentes Autónomos

<img width="1864" height="884" alt="image" src="https://github.com/user-attachments/assets/7afaf79d-953d-4fdf-9d7f-ab87cdba79c5" />

MVP event-driven para cargar documentos, procesarlos asincrónicamente y escalar excepciones a revisión humana.

## Arquitectura

- **Portal:** React + TypeScript.
- **API Core:** Node.js + Express; valida y guarda documentos en SeaweedFS (compatible con S3), registra el flujo en PostgreSQL y publica eventos en RabbitMQ.
- **Worker:** Python consume eventos, extrae texto de TXT/PDF y llama a un agente local Ollama (`qwen2.5:1.5b`) con salida JSON validada por esquema. Las reglas de cumplimiento siguen siendo deterministas.
- **Human-in-the-loop:** el portal permite aprobar o rechazar los documentos con excepciones o baja confianza.

El modelo se ejecuta localmente: no requiere API key ni cobra por solicitud. La primera ejecución descarga aproximadamente 986 MB de pesos; el uso de CPU puede hacer que el análisis tarde más que una API alojada. El worker llama a Ollama por la red interna de Docker y no publica el puerto del modelo al host.

## Requisitos

- Docker Desktop con Docker Compose

## Inicio rápido

```powershell
Copy-Item .env.example .env
docker compose up --build
```

Abre <http://localhost:8080>. Sube archivos `.txt` o `.pdf` y selecciona su tipo. Los resultados se actualizan automáticamente en el portal.

La primera ejecución espera a que Ollama descargue el modelo configurado en `OLLAMA_MODEL` (por defecto, `qwen2.5:1.5b`). El modelo y los demás datos persisten en volúmenes de Docker.

Servicios locales:

| Servicio | URL |
| --- | --- |
| Portal | http://localhost:8080 |
| API | http://localhost:3000/api |
| Almacenamiento S3 | SeaweedFS, interno en `http://seaweedfs:8333` |
| RabbitMQ Management | http://localhost:15672 |

Credenciales locales por defecto: RabbitMQ `workflow` / `workflow`. El gateway S3 de SeaweedFS está en la red interna de Docker; no publiques ese puerto fuera del entorno local.

## Flujo de procesamiento

1. La API valida formato y tamaño, guarda el objeto en SeaweedFS y registra el documento como `queued`.
2. Publica `document.uploaded` en la cola duradera `document.processing`.
3. El worker obtiene el documento y envía el texto al modelo local junto con un esquema JSON estricto por tipo de dato.
4. Valida el JSON, coteja cada cita con el texto fuente y aplica las reglas de cumplimiento en Python.
5. Solo se aprueba automáticamente si pasan las reglas y se supera el umbral de confianza; si faltan datos requeridos, la evidencia no coincide o la confianza es baja, el documento pasa a `needs_review`.
6. Si el servicio de modelo falla, el worker hace hasta tres intentos con pausas crecientes. Si no se recupera, registra `failed` y el error; se puede reintentar desde el detalle del documento.

### Confianza y manejo de errores

- Ollama entrega `fields`, `summary` y una confianza de análisis bajo un esquema validado con Pydantic. Cada campo incluye valor, confianza y una cita textual.
- El worker verifica que la cita exista en el documento y que respalde el valor. Los datos sin evidencia verificable no se usan para aprobar.
- En facturas, `amount` se normaliza como decimal sin símbolo ni código de moneda; `currency` se mantiene separado y la evidencia conserva la cita original.
- La confianza persistida es el mínimo entre la confianza global del modelo y las de los campos extraídos y verificados. El modelo es pequeño y sus puntuaciones **no están calibradas como probabilidades**; la confianza es una señal de enrutamiento, no una garantía de exactitud.
- La respuesta JSON mal formada, errores HTTP transitorios (408, 429 y 5xx) y problemas de conexión se reintentan hasta tres veces. Errores definitivos (por ejemplo, modelo inexistente) se registran como `failed`, sin autoaprobar ni reencolar indefinidamente.
- Los documentos cuyo texto supera `OLLAMA_MAX_INPUT_CHARS` (por defecto 12 000) se truncan para el análisis y se fuerzan a revisión humana.
- `POST /api/documents/:id/retry` vuelve a poner en cola documentos fallidos. Los errores y el número de intentos quedan visibles en el portal.

El agente extrae información: **no decide si un documento es legalmente válido ni sustituye una revisión profesional**. El modelo local puede equivocarse; valida las reglas y ejemplos para el proceso real antes de cualquier uso más allá de la demo.

El worker revisa campos básicos y umbrales de ejemplo; no es una herramienta de asesoría legal, financiera ni de contratación. Ajusta y valida las reglas para el proceso real antes de usarlo en producción.

## Alcance y seguridad

Este MVP **no incluye autenticación ni autorización**: las decisiones humanas, la API y la configuración de reglas no están protegidas por usuarios o roles. Usa los puertos y credenciales predeterminados únicamente en desarrollo local; no lo expongas a Internet ni cargues datos reales sin añadir autenticación, permisos, gestión de secretos y las medidas de privacidad requeridas. Los valores de ejemplo no son credenciales de producción.

La interfaz de reglas permite configurar límites por tipo de documento. Los cambios se guardan en PostgreSQL y el worker los aplica a documentos procesados después del cambio. Consulta las reglas actuales con `GET /api/rules` y actualiza cada tipo con `PUT /api/rules/cv`, `PUT /api/rules/invoice` o `PUT /api/rules/contract`.

La validación de archivos limita la carga a PDF/TXT y controla el tamaño, pero no sustituye el análisis antivirus ni la validación de contenido necesaria para producción.

## Desarrollo local sin Docker

Los servicios de PostgreSQL, RabbitMQ y SeaweedFS se pueden levantar con Compose. Ejecuta la API y el portal desde sus directorios con `npm install` y `npm run dev`. Para el worker, instala `worker/requirements.txt` en un entorno virtual y ejecuta `python worker.py`. Configura las variables de `.env.example` en cada proceso.

## API

- `GET /api/health` — estado de la API.
- `GET /api/documents` — documentos recientes.
- `GET /api/documents/:id` — detalle y resultado.
- `POST /api/documents` — multipart: `file`, `documentType` (`cv`, `invoice`, `contract`).
- `POST /api/documents/:id/decision` — JSON: `{ "decision": "approved" | "rejected", "note": "..." }`.
- `POST /api/documents/:id/retry` — reencola un documento en estado `failed`.

## Variables de entorno

Los valores de `.env.example` son exclusivamente para desarrollo local. `OLLAMA_MODEL` permite seleccionar el modelo local; `OLLAMA_MAX_INPUT_CHARS` limita el texto enviado al modelo. Sustituye los demás valores por secretos gestionados en cualquier entorno compartido.
