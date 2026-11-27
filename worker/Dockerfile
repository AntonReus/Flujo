FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY agent.py ./
COPY worker.py ./
COPY tests ./tests
CMD ["python", "-u", "worker.py"]
