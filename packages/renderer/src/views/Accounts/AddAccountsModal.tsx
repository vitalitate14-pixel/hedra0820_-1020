import { Alert, Button, Form, Input, message, Modal, Space, Table } from 'antd';
import { useEffect, useState } from 'react';
import { PlusOutlined } from '@ant-design/icons';

export default function AddAccountsModal(props: { onSuccess?: () => void }) {
  const [open, setOpen] = useState(false);
  const [issues, setIssues] = useState<Array<{ line: number; email: string; reason: string }>>([]);
  const [form] = Form.useForm();
  const [msg, msgHolder] = message.useMessage();

  // 打开时重置
  useEffect(() => {
    if (open) { form.resetFields(); setIssues([]); }
  }, [open, form]);

  // 保留原始行号，空行不参与导入。
  const parseLines = (raw: string) => {
    const accounts: Array<{ email: string; password: string; twoFactorCode: string }> = [];
    const errors: Array<{ line: number; email: string; reason: string }> = [];
    (raw || '').split(/\r?\n/).forEach((line, index) => {
      if (!line.trim()) return;
      const hasSeparator = line.includes('\t') || line.includes(',');
      const parts = line.includes('\t') ? line.split('\t') : line.split(',');
      const [email = '', password = '', twoFactorCode = ''] = parts.map(s => s.trim());
      const reasons: string[] = [];
      if (!hasSeparator) reasons.push('缺少分隔符，请用逗号或制表符分隔');
      else {
        if (!email) reasons.push('缺少邮箱');
        else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) reasons.push('邮箱格式不正确');
        if (!password) reasons.push('缺少密码');
      }
      if (reasons.length) errors.push({ line: index + 1, email: hasSeparator ? email : '', reason: reasons.join('；') });
      else accounts.push({ email, password, twoFactorCode });
    });
    return { accounts, errors };
  };

  function handleOk() {
    form
      .validateFields()
      .then((values) => {
        const { accounts: valid, errors } = parseLines(values.data);
        setIssues(errors);
        if (errors.length) return msg.warning(`有 ${errors.length} 行存在问题，请根据下方列表修改；本次尚未添加账号`);
        if (!valid.length) return msg.error('无法识别任何账号，请确认粘贴内容');

        window.db.Account.addAccounts(valid).then(() => {
          setOpen(false);
          msg.success(`已添加 ${valid.length} 个账号`);
          props.onSuccess?.();
        });
      })
      .catch(() => { });
  }

  return (
    <>
      {msgHolder}
      <Modal
        open={open}
        forceRender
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
            onValuesChange={() => setIssues([])}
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

          {issues.length > 0 && (
            <Alert
              type="warning"
              showIcon
              message={`以下 ${issues.length} 行需要修改，账号尚未导入`}
              description={
                <Table
                  size="small"
                  dataSource={issues}
                  rowKey="line"
                  pagination={false}
                  scroll={{ y: 220 }}
                  columns={[
                    { title: '行号', dataIndex: 'line', width: 60 },
                    { title: '邮箱', dataIndex: 'email', render: value => value || '无法识别' },
                    { title: '问题原因', dataIndex: 'reason' },
                  ]}
                />
              }
            />
          )}

          <Alert
            message="可从表格中直接复制粘贴。支持以【逗号】或【制表符】分隔：邮箱,密码,二步验证码  或  邮箱<Tab>密码<Tab>二步验证码"
            type="info"
            showIcon
          />
        </Space>
      </Modal>

      <Button
        type="text"
        onClick={() => setOpen(true)}
        className="add-account-btn"
        icon={<PlusOutlined />}
        title="添加账号"
      />
    </>
  );
}
