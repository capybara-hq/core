import {activationKeys} from "./controls/activation";
function Bare() {
  return <input onKeyDown={e => { if (e.key === "Enter") save(); }} />;
}
function dismiss(event: KeyboardEvent) {
  if (event.key === "Escape") close();
}
document.addEventListener("keydown", dismiss);
function choose(event: KeyboardEvent) {
  switch (event.key) {case "Enter": select();}
}
function Safe() {
  return <input {...activationKeys} onKeyDown={e => { if (e.key === "Enter") save(); }} />;
}
