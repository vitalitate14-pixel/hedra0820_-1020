import { app } from 'electron';
import path from 'path';
import fs from 'fs';
import { evdRemoteUrl } from '@main/const';
import AdmZip from 'adm-zip';
import https from 'https';

const extFolderPath = path.join(app.getPath('userData'), 'ext');
const indexJsonUri = `${evdRemoteUrl}/ext/index.json`;

if (!fs.existsSync(extFolderPath)) {
  fs.mkdirSync(extFolderPath, { recursive: true });
}

type IndexJson = {
  vpnExtension: {
    path: string;
    version: string;
  };
};

async function downloadFile(url: string, filePath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error(`下载超时: ${url}`));
    }, 30000);

    https.get(url, (response) => {
      if (response.statusCode === 301 || response.statusCode === 302) {
        const redirectUrl = response.headers.location;
        if (redirectUrl) {
          clearTimeout(timeout);
          downloadFile(redirectUrl, filePath).then(resolve).catch(reject);
          return;
        }
      }

      if (response.statusCode !== 200) {
        clearTimeout(timeout);
        reject(new Error(`下载失败, 状态码: ${response.statusCode}`));
        return;
      }

      const chunks: Buffer[] = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        clearTimeout(timeout);
        try {
          fs.writeFileSync(filePath, Buffer.concat(chunks));
          resolve();
        } catch (err) {
          reject(err);
        }
      });
      response.on('error', (err) => {
        clearTimeout(timeout);
        reject(err);
      });
    }).on('error', (err) => {
      clearTimeout(timeout);
      reject(err);
    });
  });
}

export async function checkIfNeedInstallVpnExt() {
  try {
    const localIndexJson = await getLocalIndexJson();
    if (!localIndexJson) {
      return true;
    }

    const remoteIndexJson = await getRemoteIndexJson();
    if (!remoteIndexJson) {
      console.log('[VPN Ext] 无法获取远程索引，跳过检查');
      return false;
    }
    if (remoteIndexJson.vpnExtension.version !== localIndexJson.vpnExtension.version) {
      return true;
    }

    return false;
  } catch (error) {
    console.error('[VPN Ext] 检查更新失败:', error);
    return false;
  }
}

export async function installVpnExtIfNeeded() {
  try {
    const localIndexJson = await getLocalIndexJson();
    // 远程 ext 的内容，请看 buildResources/ext
    if (!localIndexJson) {
      // 创建 ext 文件夹
      const remoteIndexJson = await getRemoteIndexJson();
      if (!remoteIndexJson) {
        console.log('[VPN Ext] 无法获取远程索引，跳过安装');
        return;
      }

      // 确保 extFolderPath 目录存在
      if (!fs.existsSync(extFolderPath)) {
        fs.mkdirSync(extFolderPath, { recursive: true });
      }

      // 写入 index.json 文件
      fs.writeFileSync(
        path.join(extFolderPath, 'index.json'),
        JSON.stringify(remoteIndexJson, null, 2),
      );

      // 下载 vpnExtension.zip 文件
      const vpnExtUri = `${evdRemoteUrl}/ext/${remoteIndexJson.vpnExtension.path}`;
      const vpnDestPath = path.join(extFolderPath, remoteIndexJson.vpnExtension.path);
      await downloadFile(vpnExtUri, vpnDestPath);

      // 解压 vpnExtPath 到 extFolderPath
      const zip = new AdmZip(vpnDestPath);
      zip.extractAllTo(path.join(path.dirname(vpnDestPath), 'vpnExtension'), true);

      // 删除 vpnExtension.zip 文件
      fs.unlinkSync(vpnDestPath);
      return;
    }

    // 判断是否有新版本
    const remoteIndexJson = await getRemoteIndexJson();
    if (!remoteIndexJson) {
      console.log('[VPN Ext] 无法获取远程索引，跳过更新');
      return;
    }
    if (remoteIndexJson.vpnExtension.version !== localIndexJson.vpnExtension.version) {
      // 删除旧的 vpnExtension 文件夹
      fs.rmdirSync(path.join(extFolderPath, 'vpnExtension'), { recursive: true });

      // 下载 vpnExtension.zip 文件
      const vpnExtUri = `${evdRemoteUrl}/ext/${remoteIndexJson.vpnExtension.path}`;
      const vpnDestPath = path.join(extFolderPath, remoteIndexJson.vpnExtension.path);
      if (fs.existsSync(path.join(path.dirname(vpnDestPath), 'vpnExtension'))) {
        fs.rmdirSync(path.join(path.dirname(vpnDestPath), 'vpnExtension'), { recursive: true });
      }

      // 下载 vpnExtension.zip 文件
      await downloadFile(vpnExtUri, vpnDestPath);

      // 解压 vpnExtPath 到 extFolderPath
      const zip = new AdmZip(vpnDestPath);
      zip.extractAllTo(path.join(path.dirname(vpnDestPath), 'vpnExtension'), true);

      // 写入 index.json 文件
      fs.writeFileSync(
        path.join(extFolderPath, 'index.json'),
        JSON.stringify(remoteIndexJson, null, 2),
      );

      // 删除 vpnExtension.zip 文件
      fs.unlinkSync(vpnDestPath);
      return;
    }

    // 没有新版本，直接返回
    return;
  } catch (error) {
    console.error('[VPN Ext] 安装/更新失败:', error);
    return;
  }
}

async function getRemoteIndexJson(): Promise<IndexJson | null> {
  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      console.log('[VPN Ext] 获取远程索引超时');
      resolve(null);
    }, 10000);

    https.get(indexJsonUri, (response) => {
      if (response.statusCode !== 200) {
        clearTimeout(timeout);
        console.log(`[VPN Ext] 获取远程索引失败, 状态码: ${response.statusCode}`);
        resolve(null);
        return;
      }

      let data = '';
      response.on('data', (chunk) => {
        data += chunk;
      });
      response.on('end', () => {
        clearTimeout(timeout);
        try {
          const json = JSON.parse(data);
          resolve(json);
        } catch (err) {
          console.error('[VPN Ext] 解析远程索引失败:', err);
          resolve(null);
        }
      });
      response.on('error', (err) => {
        clearTimeout(timeout);
        console.error('[VPN Ext] 获取远程索引错误:', err);
        resolve(null);
      });
    }).on('error', (err) => {
      clearTimeout(timeout);
      console.error('[VPN Ext] 网络请求错误:', err);
      resolve(null);
    });
  });
}

async function getLocalIndexJson(): Promise<IndexJson | null> {
  const indexJsonPath = path.join(extFolderPath, 'index.json');
  if (!fs.existsSync(indexJsonPath)) {
    return null;
  }
  const indexJsonData = fs.readFileSync(indexJsonPath, 'utf-8');
  const indexJson = JSON.parse(indexJsonData);
  return indexJson;
}

