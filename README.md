# iOS Simulator for Android Studio & VS Code

Streams and controls the iOS Simulator in an Android Studio / IntelliJ tool window or a VS Code sidebar/editor panel, powered by a bundled
[Baguette](https://github.com/tddworks/baguette) (Apache-2.0).

Requires macOS on Apple Silicon (Intel is not supported) and Xcode 26 (iOS 26 simulators).

## Android Studio / IntelliJ IDEA
Build: `./gradlew buildPlugin` (downloads the pinned Baguette release). Install the zip from `build/distributions` via
Settings > Plugins > Install Plugin from Disk.

## VS Code
Build & package:
```sh
cd vscode
npm install
npm run package
```
Install the generated `vscode/baguette-studio-*.vsix` via Extensions (`Cmd+Shift+X`) > `...` > Install from VSIX.
