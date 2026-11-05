import { useEffect, useState } from 'react';
import { Button, Input, Space, Typography, message } from 'antd';
import { FolderOpenOutlined, EditOutlined, UndoOutlined } from '@ant-design/icons';
import { IPC } from '@renderer/IPC';

const { Text } = Typography;

export default function ExtensionSettings() {
    const [extensionsPath, setExtensionsPath] = useState<string>('');
    const [defaultPath, setDefaultPath] = useState<string>('');

    useEffect(() => {
        // 读取当前设置
        IPC.send('getAppSettings').then((settings: any) => {
            if (settings?.extensionsPath) {
                setExtensionsPath(settings.extensionsPath);
            }
        });
        // 获取默认路径
        IPC.send('getInjectGlobalVars').then((vars: any) => {
            if (vars?.userDataFolder) {
                setDefaultPath(vars.userDataFolder + '/extensions');
            }
        });
    }, []);

    const openExtensionFolder = async () => {
        try {
            await IPC.send('openExtensionFolder');
        } catch (error) {
            console.error(error);
        }
    };

    const pickCustomFolder = async () => {
        try {
            const result = await IPC.send('pickExtensionsPath');
            if (result?.path) {
                setExtensionsPath(result.path);
                message.success(`扩展目录已设置为: ${result.path}`);
            }
        } catch (error) {
            console.error(error);
        }
    };

    const resetToDefault = async () => {
        try {
            await IPC.send('updateAppSettings', { extensionsPath: '' });
            setExtensionsPath('');
            message.success('已恢复默认扩展目录');
        } catch (error) {
            console.error(error);
        }
    };

    const displayPath = extensionsPath || defaultPath || '(默认)';

    return (
        <Space direction="vertical" style={{ width: '100%' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <Button
                    type="primary"
                    icon={<FolderOpenOutlined />}
                    onClick={openExtensionFolder}
                >
                    打开扩展插件文件夹
                </Button>
                <Button
                    icon={<EditOutlined />}
                    onClick={pickCustomFolder}
                >
                    自定义文件夹
                </Button>
                {extensionsPath && (
                    <Button
                        icon={<UndoOutlined />}
                        onClick={resetToDefault}
                        size="small"
                    >
                        恢复默认
                    </Button>
                )}
            </div>

            <div style={{
                fontSize: '12px',
                padding: '6px 10px',
                background: '#f5f5f5',
                borderRadius: '4px',
                wordBreak: 'break-all',
                overflow: 'hidden',
            }}>
                <Text type="secondary">
                    当前路径：{displayPath}
                    {extensionsPath && <Text type="warning" style={{ marginLeft: 8 }}>(自定义)</Text>}
                </Text>
            </div>

            <div style={{ fontSize: '12px', marginTop: '2px' }}>
                <Text type="secondary">
                    说明：请将<b>解压后</b>的 Chrome 扩展插件（包含 manifest.json 的文件夹）放入此文件夹中。
                    <br />
                    程序启动浏览器时会通过 CDP 自动加载该文件夹下的所有插件。
                </Text>
            </div>
        </Space>
    );
}
