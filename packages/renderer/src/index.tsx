import './styles/tailwind.css';
import './styles/global.less';
import 'antd/dist/reset.css';
import { createRoot } from 'react-dom/client';
import App from './App';
import BrowserSwitcher from './components/BrowserSwitcher';
import BrowserViewer from './components/BrowserViewer';
import DesktopPet from './components/DesktopPet';
import dayjs from 'dayjs';
import 'dayjs/locale/zh-cn';
import relativeTime from 'dayjs/plugin/relativeTime';
import { injectDBClient } from '@renderer/helpers/InjectDBClient';
import { injectGlobalVars } from '@renderer/helpers/injectGlobalVars';
import { SWRProvider } from '@renderer/providers/SWRProvider';

dayjs.locale('zh-cn');
dayjs.extend(relativeTime);

// 忽略 react-beautiful-dnd 的兼容性警告
const originalWarn = console.warn;
console.warn = (message, ...args) => {
  if (
    typeof message === 'string' && 
    (message.includes('defaultProps') || message.includes('key" prop'))
  ) {
    return;
  }
  originalWarn(message, ...args);
};


(async () => {
  await injectGlobalVars();
  await injectDBClient();

  const container = window.document.getElementById('root') as HTMLDivElement;
  const root = createRoot(container);
  root.render(
    <SWRProvider>
      {new URLSearchParams(window.location.search).has('pet') ? (
        <DesktopPet />
      ) : new URLSearchParams(window.location.search).has('viewer') ? (
        <BrowserViewer />
      ) : new URLSearchParams(window.location.search).has('browsers') ? (
        <BrowserSwitcher />
      ) : (
        <App />
      )}
    </SWRProvider>,
  );
})();
