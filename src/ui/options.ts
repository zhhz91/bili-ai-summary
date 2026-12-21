import { mountSettingsApp } from './settings-app';

const root = document.getElementById('app');
if (root) {
  void mountSettingsApp(root, 'options');
}
