# Universal Picture-in-Picture for Orca

Plugin Orca (`trusted-worker`) qui active automatiquement la fenêtre native **Picture-in-Picture** de Chromium pour **toutes les vidéos HTML5** (YouTube, Twitch, Vimeo, Loom, cours en ligne, etc.) et la garde visible à travers tous tes workspaces et onglets Orca.

## Fonctionnalités

- **Auto-PiP au changement de workspace** : détache automatiquement la vidéo HTML5 en cours de lecture quand tu passes sur un autre workspace.
- **Auto-PiP au changement d'onglet** : détache automatiquement la vidéo quand tu changes d'onglet navigateur dans le même workspace.
- **Toutes les vidéos HTML5** : détecte `<video>` dans la page, les Shadow DOM ouverts et les iframes same-origin (et contourne `disablePictureInPicture`).
- **Adoption du PiP manuel** : si tu ouvres le PiP à la main avant de changer d'espace, la barre de statut l'adopte automatiquement.
- **Contrôles persistants dans la barre de statut** (visibles partout) :
  - **`PiP · <titre>`** : un clic te ramène sur le workspace **et** l'onglet d'origine.
  - **Lecture / Pause** : contrôle direct depuis la barre de statut.
  - **Fermer (`×`)** : ferme la fenêtre PiP depuis n'importe quel workspace.
- **Bouton natif « Back to tab » (`⤢`) fonctionnel** : quand tu cliques sur « Back to tab » dans la fenêtre PiP Chromium (en lecture ou en pause via le réglage dédié), Orca bascule automatiquement vers le workspace **et** l'onglet d'origine en moins d'une seconde. Fermer une vidéo en lecture via `×` ne redirige pas ; pour fermer une vidéo en pause sans rediriger, utilise l'icône `×` de la barre de statut.
- **Auto-retour propre** : ferme le PiP quand tu reviens sur l'onglet/workspace d'origine.
- **Réglages natifs dans `Settings → Plugins`** : activer/désactiver l'auto-PiP (workspace et onglet), redirection au clic sur « Back to tab », ignorer les vidéos en pause, auto-fermeture au retour, largeur minimale des vidéos, bouton au repos et **liste de domaines exclus**.

## Raccourcis clavier

| Raccourci | Action |
| --- | --- |
| `Ctrl+Shift+Y` (`Cmd+Shift+Y` sur macOS) | Activer / quitter le Picture-in-Picture sur la vidéo active |
| `Ctrl+Alt+Y` (`Cmd+Option+Y` sur macOS) | Revenir au workspace et à l'onglet d'origine de la vidéo en PiP |

## Installation

Depuis GitHub :

```bash
orca plugin install https://github.com/calebrussel77/orca-universal-pip
```

*(Orca affichera le résumé des permissions et le fingerprint à approuver avec `--approve <fingerprint>`.)*

## Développement & tests

```bash
orca plugin types .
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
```
