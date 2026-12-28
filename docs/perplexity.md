# Perplexity for Engineering en la fábrica

**Los créditos de Alex caducan el 2027-01-02. Después de esa fecha NO usar el harness sin autorización nueva y explícita de Alex.** La política avisa de la fecha. No hay bloqueo por calendario. Retira el harness de los proyectos al caducar.

## Activación

1. Instala la [CLI oficial](https://github.com/perplexityai/perplexity) en `~/.local/bin/perplexity`. Alex debe ejecutar `perplexity login`. Comprueba el saldo con `perplexity computer usage` y los niveles del modelo con `perplexity computer models --efforts`.
2. Configura el límite mensual de gasto de la cuenta en la [web de Perplexity](https://www.perplexity.ai/account/usage). El tope recomendado por tarea es `--effort low --timeout 30m`. El tiempo y el esfuerzo no garantizan una cantidad máxima de créditos.
3. Con la nueva versión de Agent Islands, comprueba en salud que aparecen el harness y el perfil personal `perplexity` (directorio predeterminado `~/.perplexity`). En `factory/projects.json` añade `perplexity` a `harnesses` y, si existe, a `profiles`. Configura `harnessProfiles.perplexity` como `perplexity` o solicita `{"execution":{"implementer":"perplexity","profile":"perplexity"}}`. Night admite selección explícita y lo omite en su rotación predeterminada.
4. Usa solo proyectos de confianza. Computer opera desde la nube y puede usar herramientas locales. La [CLI headless](https://github.com/perplexityai/perplexity/blob/main/docs/automation/headless-exec.md) no expone una lista equivalente a `allowedTools`. No lo habilites donde se necesite esa restricción. Se mantiene la respuesta predeterminada de fallo ante solicitudes de aprobación.

## Consumo y seguimiento

Cada turno inicia una sesión independiente con el prompt por stdin. El entorno de Agent Islands admite `AI_PERPLEXITY_EFFORT` (low, medium o high, según modelo) y `AI_PERPLEXITY_TIMEOUT` (entero positivo de hasta cinco cifras seguido de s, m o h). Los valores vacíos o inválidos impiden el lanzamiento.

Comprueba una tarea breve de lectura y compara `result.usage.turn_credits` (estimación del turno) y `result.usage.credits` (total de sesión) con `perplexity computer session usage last --json`. Si hay concurrencia sustituye `last` por el ID. Un valor nulo o ausente no equivale a cero. Si `stable` es falso el total puede crecer. Tras interrumpir o agotar el tiempo, verifica que se detuvo la sesión remota antes de repetir.
