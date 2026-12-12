import React from "react";
import { Alert, Button, Col, Collapse, Empty, Modal, Row, Spin, Statistic, Table, Tag, Typography } from "antd";
import { PlayCircleOutlined } from "@ant-design/icons";
import { useRequest } from "ahooks";
import { taskAPI } from "../../../utils/api";
import { TASK_ERROR_LABELS, TaskFailedFile, TaskStatus } from "../../../utils/data";

const { Paragraph, Text } = Typography;

interface TaskFailureModalProps {
  open: boolean;
  projectId: string;
  taskId?: string;
  taskName?: string;
  canResume: boolean;
  resumeLoading?: boolean;
  onResume: () => void;
  onClose: () => void;
}

/** 任务失败详情：失败类别与处理建议、底片完成情况、失败底片清单及原因、原始错误 */
const TaskFailureModal: React.FC<TaskFailureModalProps> = ({
  open,
  projectId,
  taskId,
  taskName,
  canResume,
  resumeLoading,
  onResume,
  onClose,
}) => {
  const { data, loading } = useRequest(
    () => taskAPI.getTaskFailure(taskId!, projectId),
    { ready: open && Boolean(taskId), refreshDeps: [open, taskId] }
  );
  const failure = data?.Data;
  const code = failure?.ErrorCode || "UNKNOWN";
  const resumable = canResume && failure?.Status === TaskStatus.FAILED;

  return (
    <Modal
      title={`任务失败详情${taskName ? `：${taskName}` : ""}`}
      open={open}
      onCancel={onClose}
      width={900}
      destroyOnHidden
      footer={[
        <Button key="close" onClick={onClose}>关闭</Button>,
        resumable && (
          <Button key="resume" type="primary" icon={<PlayCircleOutlined />} loading={resumeLoading} onClick={onResume}>
            继续执行
          </Button>
        ),
      ]}
    >
      <Spin spinning={loading}>
        {!failure ? (
          <Empty description="暂无失败信息" />
        ) : (
          <>
            <Alert
              type="error"
              showIcon
              message={<span><Tag color="red">{TASK_ERROR_LABELS[code] || code}</Tag>任务执行失败</span>}
              description={failure.ErrorMessage || "未记录失败原因"}
              style={{ marginBottom: 16 }}
            />
            <Row gutter={16} style={{ marginBottom: 16 }}>
              <Col span={6}><Statistic title="底片总数" value={failure.TotalFiles} /></Col>
              <Col span={6}><Statistic title="已完成" value={failure.CompletedFiles} valueStyle={{ color: "#52c41a" }} /></Col>
              <Col span={6}><Statistic title="失败" value={failure.FailedFiles} valueStyle={{ color: "#ff4d4f" }} /></Col>
              <Col span={6}><Statistic title="待处理" value={failure.PendingFiles} /></Col>
            </Row>
            {resumable && (
              <Paragraph type="secondary">
                点击“继续执行”将跳过已完成的 {failure.CompletedFiles} 张底片，
                只处理失败和待处理的 {failure.FailedFiles + failure.PendingFiles} 张。
              </Paragraph>
            )}
            {failure.FailedFileList.length > 0 && (
              <Table<TaskFailedFile>
                size="small"
                rowKey="TaskFileId"
                dataSource={failure.FailedFileList}
                pagination={{ pageSize: 10, showTotal: (t) => `共 ${t} 张失败底片` }}
                columns={[
                  { title: "底片", dataIndex: "FileName", width: 200, ellipsis: true },
                  { title: "路径", dataIndex: "LogicalPath", width: 260, ellipsis: true },
                  {
                    title: "失败原因",
                    dataIndex: "ErrorMessage",
                    render: (msg?: string) => <Text type="danger">{msg || "未知原因"}</Text>,
                  },
                ]}
                style={{ marginBottom: 16 }}
              />
            )}
            {failure.ErrorDetail && (
              <Collapse
                items={[
                  {
                    key: "detail",
                    label: "原始错误信息（供技术人员排查）",
                    children: (
                      <pre style={{ maxHeight: 300, overflow: "auto", whiteSpace: "pre-wrap", fontSize: 12, margin: 0 }}>
                        {failure.ErrorDetail}
                      </pre>
                    ),
                  },
                ]}
              />
            )}
          </>
        )}
      </Spin>
    </Modal>
  );
};

export default TaskFailureModal;
