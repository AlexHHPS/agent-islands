<img src="docs/assets/banner-es.svg" alt="Agent Islands — Tus agentes. Un mismo lugar." width="100%">

**Sigue el avance y decide dónde intervenir.** Agent Islands reúne Codex y Claude Code en un workspace para macOS. Cada proyecto conserva sus conversaciones y las evidencias que permiten comprobar qué se ha entregado.

[English](README.md) · [Compilar en macOS](#instalación) · [Historial de cambios](CHANGELOG.md)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/workspace-dark.png">
  <img src="docs/assets/workspace-light.png" alt="Espacio de trabajo en estilo Cristal con navegación lateral, cuatro terminales y una decisión pendiente en Pulso." width="100%">
</picture>

## Perplexity for Engineering

**Los créditos de Alex caducan el 2027-01-02. Después NO usar Perplexity sin autorización nueva y explícita de Alex.**

Reserva el [perfil personal de fábrica](docs/perplexity.md) para proyectos de confianza. Mantén `--effort low --timeout 30m` por tarea y configura el límite mensual de gasto en la web de Perplexity.

## Qué puedes hacer

- **Organiza tus proyectos y sus agentes.** Agrupa repositorios en workspaces, guarda vistas con las terminales prioritarias y retoma conversaciones en su carpeta original. Usa perfiles separados para el trabajo y la cuenta personal.
- **Resuelve las decisiones pendientes.** Pulso señala goals bloqueados, preguntas y permisos pendientes. Abre el agente correspondiente o envíale «Continúa» cuando haya terminado su turno y pueda seguir.
- **Retoma el trabajo con contexto.** El checkpoint muestra la fecha, el avance del producto, los cambios y el siguiente paso. Puedes actualizarlo cuando se registra actividad nueva.

## Da feedback mirando el producto

Abre **Feedback**, elige un proyecto y prueba el producto dentro de Agent Islands: una página web, un simulador de iOS o un emulador de Android. Marca un trozo de pantalla, escribe qué cambiarías y la fábrica local convierte tus notas en trabajo que aceptas o descartas en Resultados. [Guía de feedback](docs/QA.md#give-product-feedback-in-a-session)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/feedback-live-es-dark.png">
  <img src="docs/assets/feedback-live-es-light.png" alt="Sesión de feedback en vivo sobre una app de iOS: tres notas junto a la pantalla, la primera hecha con la respuesta del agente, la segunda en curso y la tercera en cola." width="100%">
</picture>

- **Úsalo y márcalo con un solo gesto.** Un clic va al producto. Mantén **Control** y el cursor pasa a ser una cruz: arrastra para capturar un trozo de pantalla o haz clic para capturarla entera.
- **Web, iOS y Android.** Las páginas web y los emuladores de Android se usan desde la ventana; los simuladores de iOS también si instalas [AXe](https://github.com/cameroncooke/AXe).
- **Elige cómo trabaja la fábrica.** *En vivo* envía cada nota al agente en cuanto la guardas y muestra en la nota su estado y la respuesta. *Por rondas* te deja reunir notas y enviarlas cuando quieras; cada ronda parte del resultado de la anterior.
- **Elige quién hace los cambios.** La sesión empieza con el agente y el perfil del proyecto; puedes elegir otro de los que el proyecto permite, y se recuerda para ese proyecto.
- **Pídelo desde tu asistente.** La API local de la fábrica y su plugin de Hermes pueden abrir una sesión en tu Mac y seguirla hasta el resultado.

<img src="docs/assets/feedback-modes-es.png" alt="Inicio de una sesión de feedback con proyecto, Web, iOS o Android y la elección entre En vivo y Por rondas." width="420">

## Señálalo en el navegador y guarda la evidencia

¿Trabajas con un agente en su terminal? Abre el producto a su lado. Señala un componente o graba un recorrido y adjúntalo a tu petición. Ejecuta pruebas en un entorno registrado y guarda capturas y resultados con la revisión que se haya configurado. [Guía de navegador y QA](docs/QA.md)

<img src="docs/assets/browser-reference.png" alt="Portal de clientes junto a la terminal y un borrador con un cambio en el flujo de invitaciones." width="100%">

*Capturas con datos de demostración.*

## Personaliza el espacio de trabajo

Abre Ajustes con **⌘,**. Elige barra superior o navegación lateral, cambia entre Clásico y Cristal y configura el color y los avisos.

<img src="docs/assets/settings-general.png" alt="Ventana de Ajustes con las opciones de apariencia, color de acento, estilo Cristal y navegación lateral." width="640">

## Instalación

La vista previa para desarrolladores se compila en macOS 14+ con Xcode Command Line Tools y Node.js **24.22.2**. Instala y autentica Codex CLI, Claude Code o ambos por separado.

```bash
git clone https://github.com/AlexHHPS/agent-islands.git
cd agent-islands
npm ci
npm run build
open "build/Agent Islands.app"
```

La compilación usa firma local ad hoc. Apple Silicon está validado. Quedan pendientes la validación en Intel y un instalador público notarizado. Los resúmenes generados usan Ollama en local o el servidor compatible que configures. [Desarrollo](docs/DEVELOPMENT.md) · [Privacidad](docs/PRIVACY.md) · [Arquitectura](docs/ARCHITECTURE.md)

## Licencia y colaboración

Agent Islands es un proyecto independiente bajo [Apache 2.0](LICENSE), que permite el uso comercial. Para integraciones o soporte comercial, contacta con [@AlexHHPS en Discussions](https://github.com/AlexHHPS/agent-islands/discussions). [Contribuir](CONTRIBUTING.md) · [Licencias de terceros](THIRD_PARTY_NOTICES.md)
