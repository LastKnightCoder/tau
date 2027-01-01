import React, { PropsWithChildren } from "react";
import { RenderElementProps } from "slate-react";
import type { CheckListElement } from "../../../../types";

interface ICheckListProps {
  attributes: RenderElementProps["attributes"];
  element: CheckListElement;
}

const CheckList: React.FC<PropsWithChildren<ICheckListProps>> = props => {
  const { attributes, children } = props;

  return (
    <ul
      className="m-0 mb-[1.25em] space-y-[1.25em] ps-0 [[data-check-list-item]_&]:mb-0"
      {...attributes}
    >
      {children}
    </ul>
  );
};

export default CheckList;
