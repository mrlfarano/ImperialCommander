// Progressive enhancement: copy buttons for command blocks.
// Everything else on the page works without JavaScript.
if (navigator.clipboard?.writeText) {
  const status = document.getElementById("copy-status");

  const announce = (message) => {
    if (status) {
      status.textContent = message;
    }
  };

  for (const block of document.querySelectorAll(".term[data-copy]")) {
    const caption = block.querySelector("figcaption");
    if (!caption) {
      continue;
    }

    const button = document.createElement("button");
    button.type = "button";
    button.className = "copy";
    button.textContent = "Copy";
    button.setAttribute("aria-label", `Copy ${block.dataset.label || "commands"}`);

    const reset = () => {
      window.setTimeout(() => {
        button.textContent = "Copy";
        announce("");
      }, 2000);
    };

    button.addEventListener("click", async () => {
      const lines = [...block.querySelectorAll(".c")].map((line) => line.textContent);

      try {
        await navigator.clipboard.writeText(lines.join("\n"));
        button.textContent = "Copied";
        announce("Commands copied to the clipboard.");
      } catch {
        button.textContent = "Copy failed";
      }

      reset();
    });

    caption.appendChild(button);
  }
}
