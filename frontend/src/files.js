import { apiUrl } from './recording/api.js';

/* 小助理工作区里的文件：下载地址、大小、类型。 */
export function fileUrl(path, inline = false) {
    return apiUrl(`/api/assistant/files?path=${encodeURIComponent(path)}${inline ? '&inline=1' : ''}`);
}

export function sizeText(size) {
    if (size >= 1024 * 1024) return `${(size / 1024 / 1024).toFixed(1)} MB`;
    if (size >= 1024) return `${Math.round(size / 1024)} KB`;
    return `${size} B`;
}

export function fileExt(name = '') {
    const dot = name.lastIndexOf('.');
    return dot >= 0 ? name.slice(dot + 1).toLowerCase() : '';
}

export function fileKind(name = '', mime = '') {
    const ext = fileExt(name);
    if (mime.startsWith('image/') || ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'].includes(ext)) return { icon: 'image', tone: 'image', label: '图片' };
    if (ext === 'pdf') return { icon: 'doc', tone: 'pdf', label: 'PDF' };
    if (['xls', 'xlsx', 'csv'].includes(ext)) return { icon: 'sheet', tone: 'sheet', label: ext === 'csv' ? 'CSV' : 'Excel' };
    if (['doc', 'docx'].includes(ext)) return { icon: 'doc', tone: 'word', label: 'Word' };
    if (['ppt', 'pptx'].includes(ext)) return { icon: 'doc', tone: 'ppt', label: 'PPT' };
    return { icon: 'doc', tone: 'other', label: ext && ext.length <= 5 ? ext.toUpperCase() : '文件' };
}
