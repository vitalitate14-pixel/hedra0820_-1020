import { Alert, Button, Form, Input, message, Modal, Space } from 'antd';
import { useEffect, useState } from 'react';
import { PlusOutlined } from '@ant-design/icons';

export default function AddAccountsModal(props: { onSuccess?: () => void }) {
  const [open, setOpen] = useState(false);
  const [form] = Form.useForm();
  const [msg, msgHolder] = message.useMessage();

  // 打开时重置
  useEffect(() => {
    if (open) form.resetFields();
  }, [open, form]);

  // 同时支持以 制表符(\t) 或 逗号(,) 分隔
  const parseLines = (raw: string) =>
    (raw || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .map((line) => {
        const parts = line.includes('\t') ? line.split('\t') : line.split(',');
        const [email = '', password = '', twoFactorCode = ''] = parts.map((s) => (s ?? '').trim());
        return { email, password, twoFactorCode };
      });

  function handleOk() {
    form
      .validateFields()
      .then((values) => {
        const accounts = parseLines(values.data);
        if (accounts.length === 0) return msg.error('无法识别任何账号，请确认粘贴内容');

        const valid = accounts
          .filter((a) => a.email && a.password)
          .filter((a) => a.email.includes('@'));

        if (valid.length === 0) return msg.error('无法识别任何账号，请检查格式（邮箱 和 密码 必填）');
        if (valid.length !== accounts.length) msg.warning('检测到部分格式不正确，已自动过滤');

        window.db.Account.addAccounts(valid).then(() => {
          setOpen(false);
          msg.success(`已添加 ${valid.length} 个账号`);
          props.onSuccess?.();
        });
      })
      .catch(() => {});
  }

  return (
    <>
      {msgHolder}
      <Modal
        open={open}
        onCancel={() => setOpen(false)}
        onOk={() => form.submit()}   // 用 submit 走 Form 的 onFinish
        title="添加账号"
        width={600}
        style={{ top: 20 }}
        styles={{ body: { padding: 0 } }}
      >
        <Space direction="vertical" style={{ width: '100%', padding: 16 }}>
          <Form
            layout="vertical"
            form={form}
            initialValues={{ data: '' }}
            onFinish={handleOk}
          >
            <Form.Item
              label="账号信息（每行一个：邮箱、密码、二步验证码）"
              name="data"
              rules={[{ required: true, message: '请粘贴账号内容' }]}
            >
              <Input.TextArea
                placeholder={'示例：\nuser1@example.com,pass123,123456\nuser2@example.com\tpass456\t'}
                autoSize={{ minRows: 12, maxRows: 20 }}
              />
            </Form.Item>
          </Form>

          <Alert
            message="可从表格中直接复制粘贴。支持以【逗号】或【制表符】分隔：邮箱,密码,二步验证码  或  邮箱<Tab>密码<Tab>二步验证码"
            type="info"
            showIcon
          />
        </Space>
      </Modal>

      <Button
        type="primary"
        onClick={() => setOpen(true)}
        className="add-account-btn"
        icon={<PlusOutlined />}
      >
        添加账号
      </Button>
    </>
  );
}
