"""招商证券客户端本地文件解析器。

所有解析器只依赖文件字节，不访问客户端进程，也不访问数据库。

Example:
    from src.modules.review.parsers.day import parse_day_file
"""

# region imports
# endregion


class TdxFormatError(ValueError):
    """文件格式不符合预期时抛出，调用方据此把文件标为 rejected。"""
