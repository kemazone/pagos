# Orquestador de pagos

API REST donde cada suscriptor carga sus credenciales de una o varias pasarelas de pago y opera con todas de forma unificada (cobrar, consultar, reintegrar, recibir notificaciones).

Toma el stack, la arquitectura, la forma de trabajo y la guía de interfaz del proyecto gestión de bienes (`kemazone/gestion-app`).

## Documentos
- [`CLAUDE.md`](CLAUDE.md): normas del proyecto.
- [`docs/ARQUITECTURA.md`](docs/ARQUITECTURA.md): stack, capas, adaptadores de pasarela, multisuscriptor, secretos, CI/CD.
- [`docs/INTERFAZ-PASARELAS.md`](docs/INTERFAZ-PASARELAS.md): contrato común de las pasarelas (Mercado Pago, Mobbex, Getnet), estados, modelo de datos, idempotencia, eventos y webhooks.
- [`docs/GUIA-API.md`](docs/GUIA-API.md): cómo se diseña cada endpoint y lista de revisión.
- [`docs/GUIA-UI.md`](docs/GUIA-UI.md): guía de interfaz del panel del suscriptor.

## Estado
Definiciones iniciales (0.0.1). Todavía no hay código.

- Diseño de la interfaz común de pasarelas (`docs/INTERFAZ-PASARELAS.md`): fija el contrato que implementan los adaptadores de Mercado Pago, Mobbex y Getnet antes de escribirlos, para que los tres hilos de trabajo se alineen. Agrega los estados `autorizado` y `contracargo` y la operación `capturar`.
