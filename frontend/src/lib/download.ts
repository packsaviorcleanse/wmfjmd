// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// frontend/src/lib/download.ts —— 客户端下载：把一段**已经在手里的**文本落成文件。
//
// 后端没有导出端点，也不该为了导出再造一条能失败的网络路径：这里的每一份内容都来自
// 页面已经取到并正在渲染的数据（Backtest 的成交 CSV / 报告 JSON、Studio 的 onExport
// 同一配方）。Backtest.tsx 里那份同名私有函数是 W2 落地的，本轮不动那一页，故这里
// 只服务新增的三个导出点（记分卡 JSON / 消融 JSON / 教训 CSV）。
export function downloadText(filename: string, mime: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}
