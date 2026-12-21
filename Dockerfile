FROM node:20-alpine

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY server.js ./
COPY saas ./saas
COPY expenses ./expenses
COPY warehouse ./warehouse
COPY matprod ./matprod
COPY wir ./wir
COPY subprices ./subprices
COPY unitcost ./unitcost
COPY overhead ./overhead
COPY review ./review
COPY public ./public
COPY seed-pricedb.json ./
COPY seed-files ./seed-files

# البيانات (المشاريع، المستخدمون، الصور) تُحفظ هنا - اربطها بـ volume خارجي
RUN mkdir -p /app/data
VOLUME ["/app/data"]

ENV PORT=3000
EXPOSE 3000

CMD ["node", "server.js"]
