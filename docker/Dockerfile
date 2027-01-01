# syntax=docker/dockerfile:1
#
# 带 Python + Pillow + bash 的 SillyTavern 镜像（给 Docker 版 tavern-tools 用）。
# 官方镜像基于 Alpine，只有 Node/Git 等；这里补的图像能力对应：
#   头像缩图 / 角色卡去重 / 背景图自动压缩 / 预模糊
# 构建（在 stmd-server 仓库根目录）：
#   docker build -t sillytavern-stmd:latest -f docker/Dockerfile .
# 默认跟随官方 latest（稳定版）；要与当前酒馆一致，传 --build-arg ST_IMAGE=ghcr.io/sillytavern/sillytavern:<版本>
# 一键脚本 --with-python 会读取当前容器版本并显式传 ST_IMAGE，不依赖这个默认值。
ARG ST_IMAGE=ghcr.io/sillytavern/sillytavern:latest
FROM ${ST_IMAGE}

# python3 + py3-pillow：图像处理；bash：插件生成的 services.sh 用来起维护 API / 预模糊服务。
# 国内网络 apk 慢时可加 --build-arg ALPINE_MIRROR=https://mirrors.aliyun.com/alpine
ARG ALPINE_MIRROR=
RUN if [ -n "$ALPINE_MIRROR" ]; then \
        sed -i "s#https://dl-cdn.alpinelinux.org/alpine#${ALPINE_MIRROR%/}#g" /etc/apk/repositories; \
    fi \
    && apk add --no-cache python3 py3-pillow bash \
    && python3 -c "import PIL"
