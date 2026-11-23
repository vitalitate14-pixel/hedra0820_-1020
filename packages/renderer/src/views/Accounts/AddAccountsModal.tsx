import { Alert, Button, Form, Input, message, Modal, Space, Table } from 'antd';
import React, { useEffect, useState } from 'react';
import { PlusOutlined } from '@ant-design/icons';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function cleanCell(s: string): string {
  return String(s || '')
    .replace(/[\u200B-\u200D\uFEFF\u00A0]/g, ' ')
    .replace(/[\r\n]+/g, ' ')
    .replace(/^"+|"+$/g, '')
    .trim();
}

/**
 * 将粘贴的表格 HTML 或带引号/单元格内换行的文本统一拆成行（每行一个 string[] 单元格数组）
 * 自动处理：
 *  1) Excel / Google Sheets / 飞书 / WPS 单元格内带空换行（"xxx\n"）导致的断行
 *  2) 未加引号但因单元格换行导致「邮箱在上一行、密码/2FA 被挤到下一行」的断行自动拼接
 */
function splitAccountRows(raw: string): Array<{ line: number; cells: string[]; hadSeparator: boolean }> {
  const text = String(raw || '').replace(/^\uFEFF/, '');
  // 1) 先按引号状态机把单元格内部的 \r\n 折叠为空格，防止一个单元格被拆成多行
  const logicalLines: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      if (inQuotes && text[i + 1] === '"') {
        cur += '"';
        i++;
        continue;
      }
      // 仅当引号出现在行首或分隔符之后，或当前已在引号内时，切换引号状态
      const prev = i > 0 ? text[i - 1] : '\n';
      if (inQuotes || prev === '\n' || prev === '\r' || prev === '\t' || prev === ',') {
        inQuotes = !inQuotes;
        continue;
      }
    }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      if (inQuotes) {
        cur += ' ';
      } else {
        logicalLines.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur) logicalLines.push(cur);

  // 2) 解析每一行，并自动拼接因无引号单元格换行导致的断行
  const rows: Array<{ line: number; cells: string[]; hadSeparator: boolean }> = [];
  logicalLines.forEach((rawLine, idx) => {
    const lineNo = idx + 1;
    // 如果整行只有引号或空白（典型：单元格末尾空换行被拆出的残留 `"` 行），直接忽略
    if (!rawLine.replace(/["\s\u200B-\u200D\uFEFF\u00A0]+/g, '')) return;

    const hasFourDash = rawLine.includes('----');
    const hasTab = rawLine.includes('\t');
    const hasComma = rawLine.includes(',');
    let rawParts: string[];
    let hadSeparator = hasFourDash || hasTab || hasComma;
    if (hasFourDash) {
      rawParts = rawLine.split('----').slice(0, 3);
    } else if (hasTab) {
      rawParts = rawLine.split('\t');
    } else if (hasComma) {
      rawParts = rawLine.split(',');
    } else {
      // 兼容多空格分隔（如 "user@gmail.com pass123 totp"）
      const wsParts = rawLine.trim().split(/\s+/);
      if (wsParts.length >= 2 && EMAIL_RE.test(cleanCell(wsParts[0]))) {
        rawParts = wsParts;
        hadSeparator = true;
      } else {
        rawParts = [rawLine];
      }
    }

    const cells = rawParts.map(cleanCell);
    // 去掉末尾连续的空单元格，但保留开头的空单元格以便识别 "\t密码\t2FA" 这种续行
    while (cells.length > 1 && !cells[cells.length - 1]) cells.pop();
    if (!cells.some(Boolean)) return;

    const prev = rows[rows.length - 1];
    const firstNonEmpty = cells.find(Boolean) || '';
    const startsWithEmpty = !cells[0] && cells.length > 1;
    const isFirstEmail = EMAIL_RE.test(firstNonEmpty) || firstNonEmpty.includes('@');

    // 自动续行拼接场景 A：本行以分隔符开头（如 "\tpass\t2fa"），且上一行缺密码或 2FA
    if (prev && startsWithEmpty && prev.cells.length < 3) {
      const rest = cells.filter(Boolean);
      prev.cells.push(...rest);
      prev.hadSeparator = true;
      return;
    }
    // 自动续行拼接场景 B：上一行只有 1 个邮箱（单元格内换行把密码挤到了下一行），且本行开头不是邮箱
    if (prev && prev.cells.length === 1 && EMAIL_RE.test(prev.cells[0]) && !isFirstEmail) {
      prev.cells.push(...cells.filter(Boolean));
      prev.hadSeparator = true;
      return;
    }
    // 自动续行拼接场景 C：上一行有 [邮箱, 密码]，本行只有 1 个非邮箱字段（单元格内换行把二步验证码挤到了下一行）
    if (prev && prev.cells.length === 2 && EMAIL_RE.test(prev.cells[0]) && cells.length === 1 && !isFirstEmail) {
      prev.cells.push(cells[0]);
      prev.hadSeparator = true;
      return;
    }

    // 去除开头因多选空白列产生的空单元格（如果第 2 列才是邮箱）
    while (cells.length > 1 && !cells[0]) cells.shift();
    rows.push({ line: lineNo, cells, hadSeparator });
  });

  return rows;
}

function extractRowsFromHtmlClipboard(html: string): string[] | null {
  if (!html || !/<tr/i.test(html)) return null;
  try {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const lines: string[] = [];
    doc.querySelectorAll('tr').forEach((tr) => {
      const cells: string[] = [];
      tr.querySelectorAll('td, th').forEach((td) => {
        const sv = td.getAttribute('data-sheets-value');
        if (sv) {
          try {
            const parsed = JSON.parse(sv);
            if (parsed && parsed['2'] != null) {
              cells.push(cleanCell(String(parsed['2'])));
              return;
            }
          } catch { }
        }
        cells.push(cleanCell(td.textContent || ''));
      });
      while (cells.length > 1 && !cells[cells.length - 1]) cells.pop();
      while (cells.length > 1 && !cells[0]) cells.shift();
      if (cells.some(Boolean)) lines.push(cells.join('\t'));
    });
    return lines.length ? lines : null;
  } catch {
    return null;
  }
}

export default function AddAccountsModal(props: { onSuccess?: () => void }) {
  const [open, setOpen] = useState(false);
  const [issues, setIssues] = useState<Array<{ line: number; email: string; reason: string }>>([]);
  const [form] = Form.useForm();
  const [msg, msgHolder] = message.useMessage();

  // 打开时重置
  useEffect(() => {
    if (open) { form.resetFields(); setIssues([]); }
  }, [open, form]);

  // 保留原始行号，空行与单元格内空换行自动清理。
  const parseLines = (raw: string) => {
    const accounts: Array<{ email: string; password: string; twoFactorCode: string }> = [];
    const errors: Array<{ line: number; email: string; reason: string }> = [];
    const rows = splitAccountRows(raw || '');
    rows.forEach(({ line, cells, hadSeparator }) => {
      const [email = '', password = '', twoFactorCode = ''] = cells;
      // 跳过明显的表头行（如 "邮箱\t密码\t二步验证码"）
      if (/^(邮箱|账号|email|account)$/i.test(email) && /^(密码|password|pass)$/i.test(password)) return;
      const reasons: string[] = [];
      if (!hadSeparator && cells.length < 2) reasons.push('缺少分隔符，请用逗号或制表符分隔');
      else {
        if (!email) reasons.push('缺少邮箱');
        else if (!EMAIL_RE.test(email)) reasons.push('邮箱格式不正确');
        if (!password) reasons.push('缺少密码');
      }
      if (reasons.length) errors.push({ line, email: hadSeparator ? email : (email || ''), reason: reasons.join('；') });
      else accounts.push({ email, password, twoFactorCode: twoFactorCode.replace(/\s+/g, '') });
    });
    return { accounts, errors };
  };

  // 粘贴时自动把表格 HTML 或带单元格内换行的 TSV 规范化为每行一条干净记录
  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const html = e.clipboardData.getData('text/html');
    const text = e.clipboardData.getData('text/plain');
    const htmlLines = extractRowsFromHtmlClipboard(html);
    let cleanedLines: string[] | null = htmlLines;
    if (!cleanedLines && text && (text.includes('"') || /[\r\n]/.test(text))) {
      const parsed = splitAccountRows(text);
      if (parsed.length > 0 && parsed.some((r) => r.hadSeparator)) {
        cleanedLines = parsed.map((r) => r.cells.slice(0, 3).join('\t'));
      }
    }
    if (cleanedLines && cleanedLines.length > 0) {
      e.preventDefault();
      const target = e.currentTarget;
      const curVal = String(form.getFieldValue('data') || '');
      const start = target.selectionStart ?? curVal.length;
      const end = target.selectionEnd ?? curVal.length;
      const insertText = cleanedLines.join('\n');
      const prefix = curVal.slice(0, start);
      const suffix = curVal.slice(end);
      const needLeadingNewline = prefix.length > 0 && !prefix.endsWith('\n');
      const needTrailingNewline = suffix.length > 0 && !suffix.startsWith('\n');
      const nextVal = `${prefix}${needLeadingNewline ? '\n' : ''}${insertText}${needTrailingNewline ? '\n' : ''}${suffix}`;
      form.setFieldsValue({ data: nextVal });
      setIssues([]);
    }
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
              label={
                <Space>
                  <span>账号信息（每行一个：邮箱、密码、二步验证码）</span>
                  <Button
                    size="small"
                    type="link"
                    onClick={() => {
                      const raw = String(form.getFieldValue('data') || '');
                      const parsed = splitAccountRows(raw);
                      if (parsed.length) {
                        form.setFieldsValue({ data: parsed.map((r) => r.cells.slice(0, 3).join('\t')).join('\n') });
                        setIssues([]);
                        msg.success(`已自动合并单元格内换行并清理空行（共 ${parsed.length} 条）`);
                      }
                    }}
                  >
                    🧹 一键清理空行/单元格换行
                  </Button>
                </Space>
              }
              name="data"
              rules={[{ required: true, message: '请粘贴账号内容' }]}
            >
              <Input.TextArea
                onPaste={handlePaste}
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
