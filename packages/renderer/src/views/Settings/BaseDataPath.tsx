import { memo, useEffect, useState } from 'react';
import { Input, Space, Button, message } from 'antd';
import { IPC } from '@renderer/IPC';

const BaseDataPath = memo(() => {
  const [path, setPath] = useState('');
  const [messageApi, contextHolder] = message.useMessage();

  useEffect(() => {
    IPC.send('getBaseDataPath')
      .then(res => setPath(res || ''))
      .catch(() => { });
  }, []);

  return (
    <>
      {contextHolder}
      <Space.Compact style={{ width: '100%' }}>
        <Input
          value={path}
          onChange={(e) => setPath(e.target.value)}
          placeholder="选择或输入基础数据存储路径"
        />
        <Button
          className="btn-plain btn-compact"
          onClick={async () => {
            const r = await IPC.send('pickBaseDataPath');
            if (r?.ok) { setPath(r.path); messageApi.success('已选择：' + r.path); }
            else if (!r?.canceled) { messageApi.error(r?.error || '选择失败'); }
          }}
        >
          选择文件夹
        </Button>
        <Button
          type="primary"
          className="btn-compact"
          onClick={async () => {
            const r = await IPC.send('setBaseDataPath', { path });
            if (r?.ok) messageApi.success('已保存');
            else messageApi.error(r?.error || '保存失败');
          }}
        >
          保存路径
        </Button>
      </Space.Compact>
    </>
  );
});

export default BaseDataPath;