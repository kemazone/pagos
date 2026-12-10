# Guía de interfaz (UX/UI)

> Adoptada de gestión de bienes (`kemazone/gestion-app`, rama `feature/produccion`), con los ejemplos llevados al dominio de pagos.

Norma de trabajo para toda pantalla nueva o modificada. Se apoya en criterios consolidados —las 10 heurísticas de usabilidad de Nielsen, las pautas de accesibilidad WCAG 2.2 (nivel AA) y las prácticas habituales de diseño de formularios y tablas de datos— aplicados al panel del suscriptor (HTML + CSS en `public/styles.css`, sin framework, igual que en gestión de bienes). La API en sí se rige por `docs/GUIA-API.md`. No es una guía de estilo visual: define **cómo se reparte la información y qué se le pide a quien la usa**.

## 1. Principios (qué se evalúa en cada pantalla)

1. **Estado visible.** Quien usa la pantalla siempre sabe dónde está, qué se guardó y qué falta (avisos, estados «Pendiente», cobros rechazados marcados).
2. **Lenguaje del negocio, no del sistema.** «Cobro aprobado», «Reintegro parcial», no `status=approved` ni nombres de campos. Si un término técnico es inevitable, se explica ahí mismo.
3. **Reconocer antes que recordar.** Se elige de una lista, se muestra el nombre completo; nadie debe acordarse de códigos ni de qué significaba un control.
4. **Prevenir el error antes que avisar.** Deshabilitar lo que no corresponde, validar al salir del campo, pedir confirmación solo en lo irreversible.
5. **Consistencia.** Lo parecido se ve y funciona igual en toda la app (mismos botones, mismos avisos, mismo lugar para guardar).
6. **Lo importante primero.** Una acción principal por pantalla; lo avanzado, plegado.

## 2. Tablas y filas de formulario

- **Cada columna mide según su contenido, nunca todas iguales.** Texto largo (descripción, cliente) → toma el espacio sobrante (`1fr`, con un mínimo legible). Números → 5 a 7 rem. Unidades/códigos cortos → 4 a 5 rem. Acciones → lo justo.
- **Encabezado de columnas siempre visible** cuando hay varias filas con los mismos controles (no repetir una etiqueta en cada fila).
- **Números alineados a la derecha**, con la unidad pegada o en su columna; texto, a la izquierda.
- **El nombre completo debe poder leerse.** Si el espacio no alcanza: más ancho para esa columna, `title` con el texto completo, y scroll horizontal en paneles angostos (no recortar en silencio).
- **Acciones de fila compactas:** icono (✕, ✎) con `aria-label` y `title`, no un botón de texto que ocupe una columna entera.
- **Lo que se repite por fila va en la fila; lo que es único va fuera** (el total de la conciliación, fuera de la tabla de cobros).
- Si la lista de opciones supera unas **15**, el desplegable no alcanza: usar búsqueda/autocompletado (por ejemplo, el selector de comercios o de cuentas de una pasarela).

## 3. Etiquetas, ayudas y textos

- **Todo control tiene nombre visible** (etiqueta o encabezado) **y** nombre accesible (`aria-label` si no hay etiqueta visible).
- **Un control cuyo propósito no es obvio lleva una ayuda escrita en pantalla** (una línea, bajo el campo o en la nota de la sección). El `title`/tooltip es un complemento: **no existe en pantallas táctiles**, así que nunca es la única explicación.
- Los textos dicen **qué hacer**, no solo qué pasó: «No tenés acceso a X: pedile a un administrador el permiso», no «Error 403».
- Títulos que **nombran la acción o el objeto** y cambian con el contexto (no el mismo título en todas las pestañas).
- Evitar abreviaturas ambiguas («ref.», «UM», «cant.») sin encabezado ni ayuda.

## 4. Acciones y botones

- **Una sola acción primaria** por zona (relleno de color); las secundarias, en estilo alterno; las destructivas, diferenciadas y separadas de las frecuentes.
- **Destructivo e irreversible → confirmación** que diga qué se pierde. Reversible → mejor un «deshacer» o un estado (anular, no borrar).
- El botón **dice lo que hace** («Guardar credenciales», no «Aceptar»).
- Mientras se guarda: deshabilitar y mostrar progreso; después, confirmar con aviso.
- **Los `id` del DOM son únicos por pantalla** (un `id` repetido rompe silenciosamente el botón equivocado).

## 5. Jerarquía, espaciado y tipografía

- Agrupar lo relacionado y **separar lo que no lo es** (proximidad): más espacio entre grupos que dentro de un grupo.
- Escala de espaciado corta y repetida (`.25 / .5 / 1 / 1.5 rem`), no valores sueltos.
- Tres niveles tipográficos como máximo por pantalla (título, subtítulo, texto); lo secundario en color atenuado, nunca por debajo de `.8rem`.
- Un solo `h1/h2` por pantalla; dentro de ventanas modales, el título de la ventana no se pisa con otro.

## 6. Adaptación a distintos anchos

- Probar siempre en **360 px, 768 px y 1280 px**, y en **paneles angostos** dentro de ventanas (el detalle de un cobro dentro de una ventana no mide lo que la pantalla completa).
- Nada de anchos fijos en píxeles para texto; `min-width: 0` en los hijos de grillas/flex para que puedan encogerse.
- **Zonas táctiles de al menos 44 × 44 px** como objetivo (WCAG 2.2 exige un mínimo de 24 × 24 px) y con separación entre ellas.
- Tablas anchas → contenedor con scroll horizontal, no desbordar la página.

## 7. Accesibilidad mínima (AA)

- **Contraste** 4,5:1 para texto normal y 3:1 para texto grande y bordes de controles.
- **Foco visible** y orden de tabulación lógico; todo se puede hacer con teclado.
- **No transmitir información solo con color** (un cobro rechazado lleva texto y símbolo, no solo rojo).
- Errores **junto al campo**, con texto que explique cómo corregirlo, anunciados a lectores de pantalla (`role="alert"` o región de avisos).
- El zoom del navegador al 200 % no debe romper el uso.

## 8. Estados que toda pantalla debe resolver

| Estado | Qué se muestra |
|---|---|
| Vacío | Qué es esto y cómo empezar («Todavía no conectaste ninguna pasarela» + botón para conectar) |
| Cargando | Indicador, sin saltos de diseño |
| Error | Qué pasó y qué hacer; conserva lo que la persona ya escribió |
| Éxito | Aviso breve; el estado nuevo se ve en pantalla |
| Sin permiso / módulo apagado | Mensaje que explica el motivo y a quién pedirlo |

## 9. Descubribilidad (lecciones de gestión de bienes)

- **La función se encuentra donde se la busca.** Las credenciales de una pasarela se editan desde esa pasarela, no solo en una pantalla aparte.
- **Una entrada por tarea, salvo motivo.** Varios caminos al mismo lugar confunden; si hay más de uno, que lleven al mismo resultado.
- **El menú agrupa por trabajo** (Cobros, Conciliación, Pasarelas), no por tipo técnico de dato.
- **Que un permiso falte no puede dejar una pantalla muda:** se oculta del menú y, si se entra por enlace, se explica por qué no se puede.
- Lo avanzado (detalle de permisos, opciones raras) va **plegado**, con lo habitual a la vista.

## 10. Revisión antes de entregar (lista)

- [ ] Cada columna mide según su contenido; encabezados visibles.
- [ ] Ningún texto importante cortado; probado con un nombre muy largo.
- [ ] Todos los controles con nombre visible o accesible; abreviaturas explicadas en pantalla.
- [ ] Una acción primaria; las destructivas, confirmadas o reversibles.
- [ ] Revisado en 360 / 768 / 1280 px y en un panel angosto.
- [ ] Teclado: se llega a todo con Tab y el foco se ve.
- [ ] Estados vacío, cargando, error y sin permiso resueltos.
- [ ] Sin `id` repetidos; títulos coherentes con el contexto.
- [ ] Textos en el lenguaje del negocio, dicen qué hacer.

## Referencias

- Nielsen Norman Group, *10 Usability Heuristics for User Interface Design*.
- W3C, *Web Content Accessibility Guidelines (WCAG) 2.2*, nivel AA (contraste, foco, tamaño de objetivo, identificación de errores).
- Prácticas de diseño de formularios y tablas de datos (alineación, anchos por contenido, encabezados, etiquetas visibles).
