# Guía de la API

Equivalente a `docs/GUIA-UI.md` para quien integra: los mismos principios (estado visible, lenguaje claro, prevenir el error, consistencia) aplicados a endpoints. Norma para todo endpoint nuevo o modificado.

## 1. Forma general
- Prefijo con versión: `/api/v1/…`. Un cambio incompatible es una versión nueva; agregar campos opcionales no lo es.
- Recursos en sustantivo y plural, en español y en minúscula: `/cobros`, `/reintegros`, `/pasarelas`, `/webhooks`.
- JSON en el cuerpo, campos en `camelCase`, fechas en ISO 8601 con zona (`2026-12-10T17:44:00-03:00`).
- **Importes en número decimal con la moneda aparte** (`"importe": 1500.50, "moneda": "ARS"`), nunca en texto.
- Toda respuesta de un recurso incluye su `id` propio, la `pasarela` y el `idExterno` de la pasarela.

## 2. Documentación
- Cada endpoint queda descrito en OpenAPI (`docs/openapi.yaml`) con un ejemplo de pedido y de respuesta, incluidos los errores.
- El README tiene un ejemplo de punta a punta: crear API key → cargar credenciales → cobrar → recibir el webhook.

## 3. Errores que dicen qué hacer
Formato único:
```json
{ "error": { "codigo": "credenciales_invalidas", "mensaje": "Mercado Pago rechazó el Access Token. Volvé a cargarlo en Pasarelas > Mercado Pago.", "campo": "accessToken", "pasarela": "mercadopago", "detallePasarela": { } } }
```
- `codigo`: estable, en `snake_case`, para que el integrador lo programe.
- `mensaje`: en español, dice **qué hacer**, no solo qué pasó (mismo criterio que la guía UI, sección 3).
- `campo` cuando el error es de un dato; `detallePasarela` con la respuesta original cuando viene de la pasarela.
- Códigos HTTP: 400 dato inválido, 401 sin credencial, 403 sin permiso, 404 no existe (o es de otro suscriptor: nunca se revela), 409 conflicto o idempotencia, 422 la pasarela no admite la operación, 429 demasiados pedidos, 502/504 la pasarela falló o no respondió.

## 4. Operaciones seguras
- **`Idempotency-Key` obligatoria** en todo `POST` que mueve dinero (cobros, reintegros, cancelaciones).
- Lo irreversible no se borra: se cancela o se reintegra, y queda en el registro de eventos.
- Paginación por cursor (`?limite=50&cursor=…`) en todo listado; filtros por fecha, estado y pasarela.
- Límite de pedidos por API key, informado en los encabezados de respuesta.

## 5. Secretos y datos sensibles
- Las credenciales se aceptan en `PUT` y se devuelven **siempre enmascaradas**.
- Ningún endpoint ni log devuelve una API key completa, un token de pasarela o datos de tarjeta.

## 6. Revisión antes de entregar (lista)
- [ ] Ruta bajo `/api/v1`, nombres en español y consistentes con los existentes.
- [ ] Descrito en OpenAPI con ejemplos de éxito y de error.
- [ ] Errores con el formato único, `codigo` estable y `mensaje` que dice qué hacer.
- [ ] `Idempotency-Key` si mueve dinero; probado repitiendo el pedido.
- [ ] Aislado por suscriptor; probado que otro suscriptor recibe 404.
- [ ] Ningún secreto en la respuesta ni en el log.
- [ ] Test en `test/` que cubre el caso normal y al menos un error de la pasarela.
