import * as vscode from 'vscode';
import { MavenSearchPanel } from './mavenSearchPanel';

export function activate(context: vscode.ExtensionContext) {
  console.log('Maven Dependency Search extension is now active!');

  const disposable = vscode.commands.registerCommand('mavenSearch.openSearch', () => {
    const editor = vscode.window.activeTextEditor;
    MavenSearchPanel.createOrShow(context.extensionUri, editor);
  });

  context.subscriptions.push(disposable);
}

export function deactivate() {}
