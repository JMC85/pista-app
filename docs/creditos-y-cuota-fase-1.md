# Pista — diseño de créditos y cuota (fase 1)

Estado: diseño aprobado para desarrollo en rama; todavía no desplegado.

## Decisiones de producto
- Gratis: 8 créditos diarios.
- Premium objetivo: 20 créditos diarios. La activación de Premium queda fuera de la fase 1 porque todavía no hay cuentas ni suscripciones verificadas.
- Un crédito equivale a una llamada real a YouTube Data API `search.list`.
- Investigar tema consume 1 crédito.
- Diamantes en bruto consume 1 crédito por cada página `search.list` efectivamente solicitada (máximo 2).
- `videos.list` y `channels.list` no descuentan créditos de búsqueda; pertenecen al bucket general de cuota de YouTube.
- Límite global operativo provisional: 80 llamadas `search.list` por día. Las 20 restantes de la cuota estándar de 100 quedan como margen de seguridad. Este umbral debe poder cambiarse por configuración.

## Fuente de verdad
El backend es la única autoridad sobre créditos. El frontend no calcula ni incrementa consumo. Las respuestas de API devuelven un objeto de uso consistente, por ejemplo:
```json
{
  "usage": {
    "plan": "free",
    "limit": 8,
    "used": 3,
    "remaining": 5,
    "resetAt": "..."
  }
}
```
El frontend solo representa los valores recibidos del backend.

## Identificación fase 1
- Usuarios gratuitos continúan identificándose por la primera IP de `x-forwarded-for`, como en el sistema existente.
- Esta identificación es provisional y no equivale a una cuenta individual.
- No habilitar Premium comercial hasta contar con autenticación y verificación de suscripción en servidor.

## Contadores KV
- Contador individual diario por IP.
- Contador global diario de llamadas `search.list`.
- Las claves usan fecha del día en la zona `America/Los_Angeles` para alinear el reinicio con YouTube.
- Los incrementos y comprobaciones de ambos límites deben ejecutarse atómicamente mediante un script Lua EVAL en Upstash.
- El script debe comprobar ambos límites antes de incrementar cualquiera de ellos.
- Los contadores expiran después del siguiente reinicio más un margen corto.
- Si KV no está disponible, fallar de forma cerrada para las búsquedas (no dejar pasar tráfico sin límite).

## Flujo por endpoint
### Investigar tema
1. Validar parámetros y configuración.
2. Reservar un crédito individual y una llamada de cuota global inmediatamente antes de llamar a `search.list`.
3. Si no hay saldo individual o cuota global, responder HTTP 429 con un código de error estable y el saldo disponible.
4. Ejecutar `search.list`.
5. Continuar con `videos.list` como hasta ahora.
6. Devolver los resultados y el estado de uso actualizado.

### Diamantes en bruto
1. Validar parámetros y configuración.
2. Reservar un crédito justo antes de cada llamada a `search.list`.
3. Si la primera página está permitida, procesarla.
4. Si hay `nextPageToken`, reservar un segundo crédito antes de solicitar la segunda página.
5. Si no hay saldo para la segunda página, conservar los resultados de la primera y terminar sin hacer la segunda llamada.
6. Continuar con `videos.list` y `channels.list` como hasta ahora.
7. Devolver resultados y estado de uso actualizado.

## Errores y consistencia
- Una reserva realizada justo antes de enviar la solicitud a Google se considera consumida si no se puede determinar con certeza si Google recibió la petición. No reembolsar automáticamente ante errores de red ambiguos.
- Errores locales detectados antes de reservar no consumen créditos.
- Solicitudes simultáneas deben respetar límites individuales y globales sin excederlos.
- No contar `videos.list` ni `channels.list` en el bucket `search.list`.
- Los mensajes de límite deben distinguir entre límite individual y capacidad global agotada.

## Frontend
- Eliminar la autoridad de `localStorage` para el conteo; puede conservarse solo como caché visual no autoritativa, pero preferiblemente retirarla.
- Mostrar créditos restantes y límite diario recibidos del servidor.
- No descontar créditos cuando la búsqueda falla antes de ejecutar `search.list`.
- Actualizar el texto de Premium: nunca prometer búsquedas ilimitadas; el plan previsto ofrece 20 créditos diarios.

## Fuera de fase 1
- Registro/login y cuentas.
- Pago y webhooks de suscripción.
- Asignación individual de Premium.
- Panel administrativo o analítica de cohortes.
- Cambios de precio.
- Cambios en la lógica de resultados de Investigar o Diamantes.

## Archivos previstos
- `api/_rateLimit.js`: control atómico individual/global y respuesta de uso.
- `api/search.js`: reservar 1 crédito antes de `search.list`.
- `api/underdogs.js`: reservar 1 crédito por cada página consultada.
- `index.html`: mostrar uso devuelto por el backend y quitar el contador local como fuente de verdad.

## Seguridad y despliegue
- Desarrollar únicamente en `feature/creditos-diarios-fase-1`.
- No modificar `main` ni producción directamente.
- Probar límites, concurrencia, errores, paginación y reinicio de día en Preview.
- No fusionar ni desplegar a producción hasta revisión y aprobación del usuario.
