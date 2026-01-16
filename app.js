import express from "express";
import cors from "cors";
import bodyParser from "body-parser";
import axios from "axios";

const app = express();
const PORT = 3001;

// ====== CONFIGURAÇÕES ======
const BITRIX_WEBHOOK_URL =
  "https://interatell.bitrix24.com.br/rest/189/3sq3l7dgaubuoizb/";

// Tipo de entidade para COMPANY nos Requisites (4 = Company)
const ENTITY_TYPE_COMPANY = 4;

// Campo customizado de CNPJ na COMPANY
const FIELD_CNPJ_COMPANY = "UF_CRM_62C328883F39D";


// Campo nativo de CNPJ/CPF nos Requisites
const REQUISITE_FIELD_CNPJ = "RQ_INN";

// PRESET_ID do modelo de Requisite (Pessoa Jurídica BR)
const REQUISITE_PRESET_ID = 1;

// Campo customizado de IE na COMPANY
const FIELD_IE = "UF_CRM_1763136375";

app.use(cors());
app.use(bodyParser.json());
app.use(express.static("public")); // para servir o index.html

// Função genérica para chamar REST do Bitrix
async function bitrixCall(method, params = {}) {
  const url = `${BITRIX_WEBHOOK_URL}${method}`;
  try {
    const response = await axios.post(url, params);
    return response.data;
  } catch (err) {
    console.error("Erro Bitrix:", err.response?.data || err.message);
    throw err;
  }
}

// ====== ROTAS BACKEND ======

// 1) Consulta CNPJ na API do governo (BrasilAPI como exemplo)
app.get("/api/cnpj/:cnpj", async (req, res) => {
  try {
    // CNPJ exatamente como veio do front (com máscara)
    const rawCnpj = req.params.cnpj; // ex: "03.969.530/0001-30"
    const onlyDigits = rawCnpj.replace(/\D/g, ""); // ex: "03969530000130"

    const TOKEN = "192841300GWxnUTNthI348169120"; // seu token
    // importante: usar o CNPJ "cru" que veio do front na URL do HUB
    const url = `http://ws.hubdodesenvolvedor.com.br/v2/cnpj/?cnpj=${encodeURIComponent(
      rawCnpj
    )}&token=${TOKEN}&ie=1`;

    const response = await axios.get(url);
    const data = response.data;

    console.log("Resposta Hub CNPJ:", JSON.stringify(data, null, 2)); // DEBUG

    // Validação básica
    if (!data || data.status !== true || !data.result) {
      return res.status(400).json({
        error: "Consulta CNPJ não retornou dados válidos",
        raw: data,
      });
    }

    const r = data.result;

    // --- IE: busca em inscricoes_estaduais ---
    let ieFromApi = "";

    if (r.inscricoes_estaduais) {
      if (r.inscricoes_estaduais.ie_uf_origem) {
        ieFromApi = r.inscricoes_estaduais.ie_uf_origem;
      } else if (
        Array.isArray(r.inscricoes_estaduais.outras_ies) &&
        r.inscricoes_estaduais.outras_ies.length > 0 &&
        r.inscricoes_estaduais.outras_ies[0].numero
      ) {
        ieFromApi = r.inscricoes_estaduais.outras_ies[0].numero;
      }
    }

    // Mapeia pro formato que o front já usa + IE
    const mapped = {
      razao_social: r.nome || "",
      nome_fantasia: r.fantasia || "",
      logradouro: r.logradouro || "",
      numero: r.numero || "",
      complemento: r.complemento || "",
      bairro: r.bairro || "",
      municipio: r.municipio || "",
      uf: r.uf || "",
      cep: r.cep || "",
      email: r.email || "",
      telefone: r.telefone || "",

      // IE vindo da API (é isso que o front lê em dados.ie)
      ie: ieFromApi || "",

      // extras (se quiser usar depois)
      cnpj: onlyDigits || r.numero_de_inscricao || "",
      abertura: r.abertura || "",
      situacao: r.situacao || "",
      atividade_principal: r.atividade_principal || null,
      atividades_secundarias: r.atividades_secundarias || [],
      natureza_juridica: r.natureza_juridica || "",
      capital_social: r.capital_social || "",
      inscricoes_estaduais_raw: r.inscricoes_estaduais || null,
    };

    console.log("Payload mapeado enviado pro front:", mapped); // DEBUG

    res.json(mapped);
  } catch (err) {
    console.error(
      "Erro consulta CNPJ (Hub):",
      err.response?.data || err.message
    );
    res.status(400).json({
      error: "Erro ao consultar CNPJ na API do Hub do Desenvolvedor",
      detail: err.response?.data || err.message,
    });
  }
});

// 2) Verifica duplicidade de fornecedor pelo CNPJ (campo nativo RQ_INN)
app.post("/api/fornecedor/check-duplicidade", async (req, res) => {
  try {
    const { cnpj } = req.body;
    const cleanCnpj = cnpj.replace(/\D/g, "");

    // 2.1 - procurar Requisite com esse CNPJ vinculado a COMPANY
    const reqResult = await bitrixCall("crm.requisite.list", {
      filter: {
        [REQUISITE_FIELD_CNPJ]: cleanCnpj,
        ENTITY_TYPE_ID: ENTITY_TYPE_COMPANY,
      },
      select: ["ID", "ENTITY_ID", "RQ_COMPANY_NAME", REQUISITE_FIELD_CNPJ],
    });

    if (reqResult.error) {
      return res.status(400).json(reqResult);
    }

    const requisite = reqResult.result?.[0];

    if (!requisite) {
      // Não existe nenhum CNPJ igual
      return res.json({
        exists: false,
        company: null,
        requisite: null,
        companyType: null,
        isCustomer: false,
        isSupplier: false,
      });
    }

    // 2.2 - carregar a COMPANY (ENTITY_ID = ID da empresa)
    const companyId = requisite.ENTITY_ID;
    const compResult = await bitrixCall("crm.company.get", { id: companyId });

    if (compResult.error) {
      return res.status(400).json(compResult);
    }

    const company = compResult.result;
    const companyType = company.COMPANY_TYPE || null;
    const isCustomer = companyType === "CUSTOMER";
    const isSupplier = companyType === "SUPPLIER";

res.json({
  exists: true,
  company,
  requisite
});

  } catch (err) {
    console.error(err);
    res.status(500).json({
      error: "Erro ao verificar duplicidade por CNPJ",
      detail: err.message,
    });
  }
});

// 3) Cadastrar novo fornecedor
app.post("/api/fornecedor/create", async (req, res) => {
  try {
    const {
      cnpj,
      ie,
      razaoSocial,
      nomeFantasia,
      email,
      telefone,
      endereco,
    } = req.body;

    const cleanCnpj = cnpj.replace(/\D/g, "");

    // 3.0 – segurança extra: NÃO deixa criar se já existir CNPJ
    const dupReq = await bitrixCall("crm.requisite.list", {
      filter: {
        [REQUISITE_FIELD_CNPJ]: cleanCnpj,
        ENTITY_TYPE_ID: ENTITY_TYPE_COMPANY,
      },
      select: ["ID", "ENTITY_ID", REQUISITE_FIELD_CNPJ],
    });

    if (dupReq.result && dupReq.result.length > 0) {
  // Já existe empresa com esse CNPJ → não cria outra.
  const existingReq = dupReq.result[0];
  const compResult = await bitrixCall("crm.company.get", {
    id: existingReq.ENTITY_ID,
  });

  return res.json({
    exists: true,
    companyId: compResult.result.ID,
    message: "CNPJ já existe. Use a aba de edição."
  });
}


    // 3.1 - cria COMPANY (fornecedor novo)
    const companyFields = {
  TITLE: nomeFantasia || razaoSocial,
  COMPANY_TYPE: "SUPPLIER",
  [FIELD_IE]: ie,
  [FIELD_CNPJ_COMPANY]: cleanCnpj,   // <<< grava o CNPJ na empresa
  EMAIL: email ? [{ VALUE_TYPE: "WORK", VALUE: email }] : [],
  PHONE: telefone ? [{ VALUE_TYPE: "WORK", VALUE: telefone }] : [],
  ADDRESS: endereco?.logradouro || "",
  ADDRESS_2: endereco?.complemento || "",
  ADDRESS_CITY: endereco?.municipio || "",
  ADDRESS_REGION: endereco?.bairro || "",
  ADDRESS_PROVINCE: endereco?.uf || "",
  ADDRESS_POSTAL_CODE: endereco?.cep || "",
  ADDRESS_COUNTRY: "Brasil",
};


    const companyResult = await bitrixCall("crm.company.add", {
      fields: companyFields,
    });

    if (companyResult.error) {
      return res.status(400).json(companyResult);
    }

    const companyId = companyResult.result;

    // 3.2 - cria REQUISITE para essa empresa com o CNPJ nativo
    const requisiteFields = {
      ENTITY_TYPE_ID: ENTITY_TYPE_COMPANY,
      ENTITY_ID: companyId,
      PRESET_ID: REQUISITE_PRESET_ID,
      NAME: razaoSocial || nomeFantasia || `Fornecedor ${companyId}`,
      RQ_COMPANY_NAME: razaoSocial || nomeFantasia || "",
      [REQUISITE_FIELD_CNPJ]: cleanCnpj,
    };

    const reqResult = await bitrixCall("crm.requisite.add", {
      fields: requisiteFields,
    });

    if (reqResult.error) {
      return res.status(400).json(reqResult);
    }

    res.json({
      success: true,
      companyId,
      requisiteId: reqResult.result,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({
      error: "Erro ao criar fornecedor",
      detail: err.message,
    });
  }
});

// 4) Atualizar fornecedor existente
app.post("/api/fornecedor/update", async (req, res) => {
  try {
    const {
      id, // ID da COMPANY
      cnpj,
      ie,
      razaoSocial,
      nomeFantasia,
      email,
      telefone,
      endereco,
    } = req.body;

    const cleanCnpj = cnpj.replace(/\D/g, "");

    // 4.1 - atualiza COMPANY (não mexe em COMPANY_TYPE aqui!)
const companyFields = {
  TITLE: nomeFantasia || razaoSocial,
  [FIELD_IE]: ie,
  [FIELD_CNPJ_COMPANY]: cleanCnpj,   // <<< mantém o CNPJ atualizado na empresa
  EMAIL: email ? [{ VALUE_TYPE: "WORK", VALUE: email }] : [],
  PHONE: telefone ? [{ VALUE_TYPE: "WORK", VALUE: telefone }] : [],
  ADDRESS: endereco?.logradouro || "",
  ADDRESS_2: endereco?.complemento || "",
  ADDRESS_CITY: endereco?.municipio || "",
  ADDRESS_REGION: endereco?.bairro || "",
  ADDRESS_PROVINCE: endereco?.uf || "",
  ADDRESS_POSTAL_CODE: endereco?.cep || "",
  ADDRESS_COUNTRY: "Brasil",
};



    const companyResult = await bitrixCall("crm.company.update", {
      id,
      fields: companyFields,
    });

    if (companyResult.error) {
      return res.status(400).json(companyResult);
    }

    // 4.2 - procura um REQUISITE existente pra essa company
    const reqList = await bitrixCall("crm.requisite.list", {
      filter: {
        ENTITY_TYPE_ID: ENTITY_TYPE_COMPANY,
        ENTITY_ID: id,
      },
      select: ["ID", REQUISITE_FIELD_CNPJ],
    });

    let requisiteId = reqList.result?.[0]?.ID || null;

    const requisiteFields = {
      RQ_COMPANY_NAME: razaoSocial || nomeFantasia || "",
      [REQUISITE_FIELD_CNPJ]: cleanCnpj,
    };

    if (requisiteId) {
      // Atualiza o existente
      const reqUpdate = await bitrixCall("crm.requisite.update", {
        id: requisiteId,
        fields: requisiteFields,
      });
      if (reqUpdate.error) {
        return res.status(400).json(reqUpdate);
      }
    } else {
      // Não tinha, cria um novo
      const reqCreate = await bitrixCall("crm.requisite.add", {
        fields: {
          ...requisiteFields,
          ENTITY_TYPE_ID: ENTITY_TYPE_COMPANY,
          ENTITY_ID: id,
          PRESET_ID: REQUISITE_PRESET_ID,
          NAME: razaoSocial || nomeFantasia || `Fornecedor ${id}`,
        },
      });
      if (reqCreate.error) {
        return res.status(400).json(reqCreate);
      }
      requisiteId = reqCreate.result;
    }

    res.json({ success: true, requisiteId });
  } catch (err) {
    console.error(err);
    res.status(500).json({
      error: "Erro ao atualizar fornecedor",
      detail: err.message,
    });
  }
});

// 5) Buscar fornecedor por ID (para aba de edição básica)
app.get("/api/fornecedor/:id", async (req, res) => {
  try {
    const { id } = req.params;

    const result = await bitrixCall("crm.company.get", { id });

    if (result.error) {
      return res.status(400).json(result);
    }

    res.json(result.result);
  } catch (err) {
    res
      .status(500)
      .json({ error: "Erro ao buscar fornecedor", detail: err.message });
  }
});

// 6) Listar contatos para vincular
app.get("/api/contatos", async (req, res) => {
  try {
    const { search } = req.query;

    const params = {
      select: ["ID", "NAME", "LAST_NAME", "PHONE", "EMAIL"],
      order: { NAME: "ASC" },
      filter: {},
    };

    if (search) {
      // filtro simples por nome
      params.filter["%NAME"] = search;
    }

    const result = await bitrixCall("crm.contact.list", params);

    if (result.error) {
      return res.status(400).json(result);
    }

    res.json(result.result || []);
  } catch (err) {
    res
      .status(500)
      .json({ error: "Erro ao listar contatos", detail: err.message });
  }
});

// 7) Vincular contatos ao fornecedor
app.post("/api/fornecedor/vincular-contatos", async (req, res) => {
  try {
    const { companyId, contactIds } = req.body;

    if (!companyId || !Array.isArray(contactIds)) {
      return res.status(400).json({ error: "Parâmetros inválidos" });
    }

    const promises = contactIds.map((contactId) =>
      bitrixCall("crm.company.contact.add", {
        id: companyId,
        fields: { CONTACT_ID: contactId },
      })
    );

    const results = await Promise.all(promises);

    res.json({ success: true, results });
  } catch (err) {
    res
      .status(500)
      .json({ error: "Erro ao vincular contatos", detail: err.message });
  }
});

// ====== START SERVER ======
app.listen(PORT, () => {
  console.log(`Servidor rodando em http://localhost:${PORT}`);
});
